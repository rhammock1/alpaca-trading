# $1,000 sleeve inside the large paper account: short design

Date: 2026-11-20. Status: approved by owner 2026-11-20. A small change to the swing trader
(`2026-11-19-swing-trader-design.md`).

## Why

Alpaca can't reset a paper account's balance; the only option is deleting the account and creating a new one, which
the owner doesn't want to do now. The account holds about $418k. The owner wants the trader to behave as if it had
$1,000, so paper results stay meaningful for a later $1,000 live account.

## What exists today, and the gaps

`maxDeployedCapitalUsd: 1000` already caps the market value of positions plus open buys. Gaps:

- **Losses get topped up.** After a $200 loss, positions are worth $800, and the cap lets the trader buy $200 more.
  A real $1,000 account would only have $800.
- **The drawdown halt measures the whole account.** A 15% drop on $418k never happens, so the halt can never trip.
- **Cash comes from the account.** The settled-cash estimate is about $418k, so cash never limits a buy.
- **Reports compare against the whole account.** Since-start vs SPY is measured on $418k, which makes the result
  meaningless.

## Design

- **New limit:** `sleeveStartingCapitalUsd: 1000` in `risk-limits.json` and the presets, bounded by `HARD_CAPS`.
- **Sleeve state** in the ledger's atomic `cost-basis.json` unit: `sleeve: {startDate, startingCapitalUsd,
  realizedPnlUsd}`. `realizedPnlUsd` grows with every realized P&L the ledger already computes. `startDate` is set
  on the first non-dry run.
- **Sleeve figures,** computed by code from the snapshot and the ledger:
  - `sleeveCash = startingCapital + realizedPnl − Σ(cost basis of held shares) − open-buy notional`
  - `sleeveEquity = sleeveCash + open-buy notional + Σ(market value of held positions)`
- **Gate:**
  - A buy's spendable cash is `min(estimated settled cash, sleeveCash) − cashReserveUsd`.
  - `maxDeployedCapitalUsd` stays as an extra ceiling.
  - If the sleeve can't be computed (cost basis unknown for a held symbol, or unreadable ledger state), buys fail
    closed. Sells are unaffected.
- **Drawdown halt:** the high-water mark and the 15% halt use `sleeveEquity`, not account equity.
- **Daily loss limit:** unchanged. The trader is the only thing trading this account, so the account's day change in
  dollars is the sleeve's day change.
- **Reports and app:** the daily report and the app show sleeve equity, sleeve return vs SPY from the sleeve start date,
  and sleeve cash. The account balance appears only as a small "Paper account" line.
- **Account guard:** unchanged (no margin, no shorting, cash ≥ 0, multiplier 1).
- **Positions the trader didn't open:** the paper account holds none today. If one ever appears, the account guard
  already halts on disallowed positions. A long position with no ledger entry makes `sleeveCash` unknown, so buys fail
  closed and the owner gets the existing `cost_basis_unknown` alert.

## Testing

- Gate:
  - a $200 realized loss cuts the next buy's room to $800 (no top-up)
  - spendable cash is the minimum of the two
  - unknown sleeve blocks buys but not sells
- Ledger: `realizedPnlUsd` accumulates atomically with replay safety, using the existing applied-set mechanism.
- HWM: the drawdown halt trips at a 15% sleeve drop while the account barely moves.
- Report: sleeve figures are shown, and the account is shown only on its own line.

## Path to live

When a real $1,000 cash account is used, the sleeve equals the whole account, and the same code applies unchanged.
