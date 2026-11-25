/*
 * Wash-trade conflicts between the two agents. Alpaca can refuse a sell while a buy in the same stock is open anywhere in
 * the account, so before a sell every open buy of it by either agent is cancelled (wash_conflict). A buy is skipped while
 * the other agent has a sell of it open. Runs under the account lock, after the gate and before the submit.
 *
 * Nothing else is ever cancelled here, and never an order without an agent's tag. Neither agent's kill switch matters for a
 * cancel: it only withdraws an order this system placed. A cancelled entry stays active in its agent's plan and is sent
 * again by that agent's next run.
 */

const {approveCancel} = require('./risk-gate');
const {agentOfClientOrderId, assertKnownAgent} = require('./agents');
const {redactClip} = require('./journal');

// What ends an order for good. (A replaced one lives on under another id.)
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
 * @description Cancels one open buy and makes sure of it.
 * @param {Object} order Open order.
 * @param {Object} p {allOpenOrders, broker, journal}.
 * @returns {Promise<string|null>} null when the order is certainly closed, else why it is not
 */
async function cancelBuy(order, {allOpenOrders, broker, journal}) {
  const {cancel, reasons} = approveCancel({order, reason: 'wash_conflict', openOrders: allOpenOrders});
  if(!cancel) {
    return `cancel refused: ${reasons.join('; ')}`;
  }
  const {orderId, clientOrderId, symbol} = cancel;
  const note = {orderId, clientOrderId, symbol, agent: agentOfClientOrderId(clientOrderId)};
  try {
    // Re-read by cancelOrder: it may have filled first, or still be open.
    const after = await broker.cancelOrder(cancel);
    const isClosed = !!after && after.id === orderId && CLOSED_STATUSES.has(after.status);
    const result = {...note, reason: 'wash_conflict', status: after ? after.status : null, filledQty: after ? after.filled_qty : null};
    if(isClosed) {
      journal.write('order_cancelled', result);
      return null;
    }
    journal.write('order_cancel_failed', result);
    return `still ${redactClip(after && after.status, 20)} after the cancel`;
  } catch(err) {
    const error = redactClip(err && err.code === 'CANCEL_UNKNOWN' ? 'its state is unknown after the cancel' : err.message, 150);
    journal.write('order_cancel_failed', {...note, reason: 'wash_conflict', error});
    return error;
  }
}

/**
 * @description Decides what of a list of gate-approved orders may be sent now.
 * @param {Object} p
 * @param {Object[]} p.intents Gate-approved orders.
 * @param {Object[]} p.allOpenOrders Every open order of the account: raw broker.getOpenOrders output.
 * @param {Object} p.broker Broker (or view) with cancelOrder.
 * @param {Object} p.agent Profile from getAgent: whose orders these are.
 * @param {Object} p.journal Journal.
 * @param {boolean} [p.isDry] Cancel nothing; say what would be cancelled.
 * @param {number} [p.until] Time (ms) after which no further cancel is started.
 * @param {Function} [p.now] Clock, ms.
 * @returns {Promise<{send: Object[], withheld: {intent: Object, reason: string}[], skipped: Object[]}>} withheld: sells
 *   whose conflict could not be cleared (the next run tries again); skipped: buys
 */
async function resolveConflicts(p) {
  const {intents, allOpenOrders, broker, agent, journal, isDry = false, until = Infinity, now = Date.now} = p;
  assertKnownAgent(agent);
  const open = Array.isArray(allOpenOrders) ? allOpenOrders : [];
  const out = {send: [], withheld: [], skipped: []};
  for(const intent of intents) {
    const {symbol, side, kind} = intent;
    // Anything the other agent has open that is not certainly a buy counts as a sell.
    const isOtherSell = o => ownerOf(o) && ownerOf(o) !== agent.id && o.symbol === symbol && o.side !== 'buy';
    const otherSell = side === 'sell' ? null : open.find(isOtherSell);
    let why = null;
    for(const order of blockingBuys(intent, open)) {
      if(isDry) {
        const {id: orderId, client_order_id: clientOrderId} = order;
        journal.write('conflict_cancel_dry_run', {symbol, orderId, clientOrderId, agent: ownerOf(order)});
      } else if(why === null) {
        // eslint-disable-next-line no-await-in-loop
        why = now() >= until ? 'no time left to cancel it' : await cancelBuy(order, {allOpenOrders: open, broker, journal});
      }
    }
    if(otherSell) {
      journal.write('skipped_other_agent_sell', {symbol, kind, agent: ownerOf(otherSell), orderId: otherSell.id});
      out.skipped.push(intent);
    } else if(why === null) {
      out.send.push(intent);
    } else {
      journal.write('sell_withheld_conflict', {symbol, kind, reason: why});
      out.withheld.push({intent, reason: why});
    }
  }
  return out;
}

module.exports = {resolveConflicts, blockingBuys};
