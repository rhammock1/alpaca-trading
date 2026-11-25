/*
 * Wash-trade conflicts between the two agents. Alpaca can refuse a sell while a buy in the same stock is open anywhere in
 * the account, so before a sell every open buy of it by either agent, the seller's own included, is cancelled
 * (wash_conflict). A buy is skipped while the other agent has a sell of it open. Runs under the account lock, after the gate
 * and before the submit.
 *
 * Nothing else is ever cancelled here, and never an order without an agent's tag. Neither agent's kill switch matters for a
 * cancel: it only withdraws an order this system placed. The other agent's cancelled entry stays active in its plan and is
 * sent again by its next run; the seller's own is closed by the caller (`cancelled`), since the position is being sold.
 * Each cancel is on record first (conflict-log.js). Once Alpaca has refused a sell of a symbol whose conflict was cleared, the
 * conflict was not the reason: after 2 more completed cancels that day no further buy is cancelled for it, and its sells go
 * out beside whatever buy is open, until one is accepted.
 */

const {approveCancel} = require('./risk-gate');
const {agentOfClientOrderId, assertKnownAgent} = require('./agents');
const {readConflictCancels, recordCancel, recordDone} = require('./conflict-log');
const {redactClip} = require('./journal');
const {etDate} = require('./time');

// What ends an order for good. (A replaced one lives on under another id.)
const MAX_CANCELS_AFTER_REJECTION = 2;
// Sells of everything that may be sold. (A trim keeps the position.)
const EXIT_KINDS = new Set(['stop', 'target', 'exit']);
const CLOSED_STATUSES = new Set(['filled', 'canceled', 'expired', 'rejected']);

/**
 * @description The agent that placed an order.
 * @param {*} o Order, untrusted.
 * @returns {string|null} 'swing', 'day' or null
 */
const ownerOf = o => (o ? agentOfClientOrderId(o.client_order_id) : null);

/**
 * @description Open buys that stand in the way of a sell.
 * @param {Object} intent Order to send.
 * @param {Object[]} allOpenOrders Every open order of the account.
 * @returns {Object[]} either agent's open buys of the symbol ([] for a buy)
 */
const blockingBuys = (intent, allOpenOrders) => (intent.side === 'sell'
  ? allOpenOrders.filter(o => ownerOf(o) && o.symbol === intent.symbol && o.side === 'buy') : []);

/**
 * @description Sends a gate-issued cancel and makes sure of it. Journaled either way.
 * @param {Object} cancel From approveCancel.
 * @param {Object} p {broker, journal, onClosed (called as soon as the order is certainly closed)}.
 * @returns {Promise<{why: (string|null), order: (Object|null)}>} why: null when the order is certainly closed, else why it is
 *   not; order: the last read of it (null: its state is unknown)
 */
async function sendCancel(cancel, {broker, journal, onClosed = () => {}}) {
  const {orderId, clientOrderId, symbol, reason} = cancel;
  const note = {orderId, clientOrderId, symbol, agent: agentOfClientOrderId(clientOrderId)};
  try {
    // Re-read by cancelOrder: it may have filled first, or still be open.
    const after = await broker.cancelOrder(cancel);
    const isClosed = !!after && after.id === orderId && CLOSED_STATUSES.has(after.status);
    const result = {...note, reason, status: after ? after.status : null, filledQty: after ? after.filled_qty : null};
    if(isClosed) {
      onClosed();
      journal.write('order_cancelled', result);
      return {why: null, order: after};
    }
    journal.write('order_cancel_failed', result);
    return {why: `still ${redactClip(after && after.status, 20)} after the cancel`, order: after || null};
  } catch(err) {
    const isUnknown = !!err && err.code === 'CANCEL_UNKNOWN';
    const error = redactClip(isUnknown ? 'its state is unknown after the cancel' : err.message, 150);
    journal.write('order_cancel_failed', {...note, reason, error});
    return {why: error, order: null};
  }
}

/**
 * @description Cancels one open buy and makes sure of it.
 * @param {Object} order Open order.
 * @param {Object} p {allOpenOrders, broker, journal, stateDir}.
 * @returns {Promise<string|null>} null when the order is certainly closed, else why it is not
 */
async function cancelBuy(order, {allOpenOrders, broker, journal, stateDir}) {
  const {cancel, reasons} = approveCancel({order, reason: 'wash_conflict', openOrders: allOpenOrders});
  if(!cancel) {
    return `cancel refused: ${reasons.join('; ')}`;
  }
  if(stateDir) {
    recordCancel(stateDir, cancel, {now: new Date(), journal});
  }
  const onClosed = () => stateDir && recordDone(stateDir, cancel.orderId, {now: new Date(), journal});
  const {why} = await sendCancel(cancel, {broker, journal, onClosed});
  return why;
}

/**
 * @description Whether a symbol has had the cancels it may have today: MAX_CANCELS_AFTER_REJECTION completed ones since its
 *   first refused sell.
 * @param {string|null} stateDir The selling agent's state directory.
 * @param {string} symbol Symbol.
 * @param {Object} journal Journal.
 * @returns {boolean} whether no further cancel is made for it today
 */
function isCancelledOut(stateDir, symbol, journal) {
  const {cancels, rejections} = stateDir ? readConflictCancels(stateDir, journal) : {cancels: [], rejections: []};
  const today = etDate();
  const isOfToday = r => r.symbol === symbol && r.date === today;
  const refusedAt = Math.min(...rejections.filter(isOfToday).map(r => Date.parse(r.at)));
  const isAfter = c => Date.parse(c.doneAt) > refusedAt;
  return cancels.filter(c => isOfToday(c) && isAfter(c)).length >= MAX_CANCELS_AFTER_REJECTION;
}

/**
 * @description Cancels an agent's own open buys of symbols whose exit is due in this run though no sell can be sent: what was
 *   bought today cannot be sold today, and no more of it should be bought.
 * @param {Object} p
 * @param {Object[]} p.intents The executor's exit intents.
 * @param {Object[]} p.allOpenOrders Raw broker.getOpenOrders output.
 * @param {Object} p.broker Broker (or view) with cancelOrder.
 * @param {Object} p.agent Profile from getAgent.
 * @param {Object} p.journal Journal.
 * @param {string} [p.stateDir] The agent's state directory, for the record of cancels.
 * @param {boolean} [p.isDry] Cancel nothing; say what would be cancelled.
 * @param {number} [p.until] Time (ms) after which no further cancel is started.
 * @param {Function} [p.now] Clock, ms.
 * @returns {Promise<{cancelled: Object[], failed: Object[]}>} cancelled as resolveConflicts; failed: {symbol, reason}
 */
async function cancelOwnBuys(p) {
  const {intents, allOpenOrders, broker, agent, journal, stateDir = null} = p;
  const {isDry = false, until = Infinity, now = Date.now} = p;
  assertKnownAgent(agent);
  const open = Array.isArray(allOpenOrders) ? allOpenOrders : [];
  const out = {cancelled: [], failed: []};
  for(const {symbol} of intents.filter(i => i.side === 'sell' && EXIT_KINDS.has(i.kind))) {
    const own = open.filter(o => ownerOf(o) === agent.id && o.symbol === symbol && o.side === 'buy');
    for(const order of own) {
      const {id: orderId, client_order_id: clientOrderId} = order;
      if(isDry) {
        journal.write('conflict_cancel_dry_run', {symbol, orderId, clientOrderId, agent: agent.id});
      } else {
        const cancel = () => cancelBuy(order, {allOpenOrders: open, broker, journal, stateDir});
        // eslint-disable-next-line no-await-in-loop
        const why = now() >= until ? 'no time left to cancel it' : await cancel();
        if(why === null) {
          out.cancelled.push({symbol, orderId, clientOrderId, agent: agent.id});
        } else {
          out.failed.push({symbol, reason: why});
        }
      }
    }
  }
  return out;
}

/**
 * @description Decides what of a list of gate-approved orders may be sent now.
 * @param {Object} p
 * @param {Object[]} p.intents Gate-approved orders.
 * @param {Object[]} p.allOpenOrders Every open order of the account: raw broker.getOpenOrders output.
 * @param {Object} p.broker Broker (or view) with cancelOrder.
 * @param {Object} p.agent Profile from getAgent: whose orders these are.
 * @param {Object} p.journal Journal.
 * @param {string} [p.stateDir] The agent's state directory, for the record of cancels.
 * @param {boolean} [p.isDry] Cancel nothing; say what would be cancelled.
 * @param {number} [p.until] Time (ms) after which no further cancel is started.
 * @param {Function} [p.now] Clock, ms.
 * @returns {Promise<{send: Object[], withheld: {intent: Object, reason: string}[], skipped: Object[],
 *   cancelled: Object[], capped: Object[]}>} withheld: sells whose conflict could not be cleared (the next run tries again);
 *   skipped: buys; cancelled: {symbol, orderId, clientOrderId, agent} of every buy that is now closed; capped: those of
 *   `send` that go out beside an open buy, because no more is cancelled for them today
 */
async function resolveConflicts(p) {
  const {intents, allOpenOrders, broker, agent, journal, stateDir = null} = p;
  const {isDry = false, until = Infinity, now = Date.now} = p;
  assertKnownAgent(agent);
  const open = Array.isArray(allOpenOrders) ? allOpenOrders : [];
  const out = {send: [], withheld: [], skipped: [], cancelled: [], capped: []};
  for(const intent of intents) {
    const {symbol, side, kind} = intent;
    let isCapped = false;
    // Anything the other agent has open that is not certainly a buy counts as a sell.
    const isOtherSell = o => ownerOf(o) && ownerOf(o) !== agent.id && o.symbol === symbol && o.side !== 'buy';
    const otherSell = side === 'sell' ? null : open.find(isOtherSell);
    let why = null;
    for(const order of blockingBuys(intent, open)) {
      if(isDry) {
        const {id: orderId, client_order_id: clientOrderId} = order;
        journal.write('conflict_cancel_dry_run', {symbol, orderId, clientOrderId, agent: ownerOf(order)});
      } else if(why === null && isCancelledOut(stateDir, symbol, journal)) {
        isCapped = true;
      } else if(why === null) {
        const cancel = () => cancelBuy(order, {allOpenOrders: open, broker, journal, stateDir});
        // eslint-disable-next-line no-await-in-loop
        why = now() >= until ? 'no time left to cancel it' : await cancel();
        if(why === null) {
          out.cancelled.push({symbol, orderId: order.id, clientOrderId: order.client_order_id, agent: ownerOf(order)});
        }
      }
    }
    if(otherSell) {
      journal.write('skipped_other_agent_sell', {symbol, kind, agent: ownerOf(otherSell), orderId: otherSell.id});
      out.skipped.push(intent);
    } else if(why === null) {
      out.send.push(intent);
      if(isCapped) {
        journal.write('conflict_cancel_capped', {symbol, kind});
        out.capped.push(intent);
      }
    } else {
      journal.write('sell_withheld_conflict', {symbol, kind, reason: why});
      out.withheld.push({intent, reason: why});
    }
  }
  return out;
}

module.exports = {resolveConflicts, blockingBuys, cancelOwnBuys, sendCancel};
