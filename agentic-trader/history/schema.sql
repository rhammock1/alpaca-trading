-- The trade history (database trader_history). `history sync` runs this file every time: it only creates what is missing.
--
-- Amounts and quantities are numeric, never floating point. Nothing here is about the Alpaca account: every figure is one
-- agent's own (its sleeve). Every string was redacted before it got here (rows.js).
--
-- What comes from a line of an append-only file has the id '<agent>:<file>:<offset of the line in bytes>', the hash of the
-- line, and the generation of the file: a file that was replaced or cut is read again from its start, one generation higher.

CREATE TABLE IF NOT EXISTS schema_version (
  id integer PRIMARY KEY,
  version integer NOT NULL
);
INSERT INTO schema_version (id, version) VALUES (1, 1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS agents (
  id text PRIMARY KEY,
  order_prefix text NOT NULL,
  sandbox_only boolean NOT NULL,
  sleeve_start_date text,
  sleeve_start_usd numeric
);

-- Calls of Claude: weekly reviews, check-ins, day sessions, rehearsals of day sessions (one row per day).
CREATE TABLE IF NOT EXISTS reviews (
  id text PRIMARY KEY,
  agent text NOT NULL,
  file text NOT NULL,
  line_offset bigint NOT NULL,
  line_hash text NOT NULL,
  generation integer NOT NULL,
  ts timestamptz,
  kind text NOT NULL,
  review_id text,
  cycle_id text,
  session text,
  engine text,
  model text,
  cost_usd numeric,
  market_view text,
  candidates integer,
  offered jsonb,
  error text,
  skipped text,
  is_dry boolean NOT NULL,
  payload jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS reviews_agent_ts ON reviews (agent, ts);
CREATE INDEX IF NOT EXISTS reviews_agent_cycle ON reviews (agent, cycle_id);
CREATE INDEX IF NOT EXISTS reviews_agent_review ON reviews (agent, review_id);

-- What Claude proposed. entry_id is the plan entry's: orders.plan_entry_id, fills.plan_entry_id and lots.plan_entry_id name it.
CREATE TABLE IF NOT EXISTS recommendations (
  id text PRIMARY KEY,
  agent text NOT NULL,
  file text NOT NULL,
  line_offset bigint NOT NULL,
  line_hash text NOT NULL,
  generation integer NOT NULL,
  ts timestamptz,
  review text,
  review_id text,
  cycle_id text,
  entry_id text,
  origin text,
  symbol text,
  action text,
  target_usd numeric,
  limit_price_max numeric,
  valid_until text,
  stop_price numeric,
  target_price numeric,
  review_by text,
  horizon text,
  confidence numeric,
  thesis text,
  sources jsonb NOT NULL,
  is_accepted boolean NOT NULL,
  reasons jsonb NOT NULL,
  plan_status text,
  is_dry boolean NOT NULL,
  payload jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS recommendations_agent_entry ON recommendations (agent, entry_id);
CREATE INDEX IF NOT EXISTS recommendations_agent_symbol ON recommendations (agent, symbol, ts);
CREATE INDEX IF NOT EXISTS recommendations_agent_cycle ON recommendations (agent, cycle_id);

CREATE TABLE IF NOT EXISTS orders (
  order_id text PRIMARY KEY,
  agent text NOT NULL,
  client_order_id text,
  symbol text,
  side text,
  qty numeric,
  limit_price numeric,
  order_type text,
  kind text,
  plan_entry_id text,
  exit_reason text,
  horizon text,
  stop_price numeric,
  target_price numeric,
  submitted_at timestamptz,
  status text,
  status_at timestamptz,
  filled_qty numeric,
  filled_avg_price numeric
);
CREATE INDEX IF NOT EXISTS orders_agent_client ON orders (agent, client_order_id);
CREATE INDEX IF NOT EXISTS orders_agent_symbol ON orders (agent, symbol, submitted_at);

-- The lines of the agents' ledgers. line_type 'adjustment' is the owner's correction of the books (with its reason), not a trade.
CREATE TABLE IF NOT EXISTS fills (
  agent text NOT NULL,
  fill_id text NOT NULL,
  line_type text NOT NULL CHECK (line_type IN ('fill', 'adjustment')),
  order_id text,
  client_order_id text,
  symbol text NOT NULL,
  side text NOT NULL CHECK (side IN ('buy', 'sell')),
  qty numeric NOT NULL,
  price numeric NOT NULL,
  filled_at timestamptz NOT NULL,
  plan_entry_id text,
  kind text,
  exit_reason text,
  reason text,
  payload jsonb NOT NULL,
  PRIMARY KEY (agent, fill_id, line_type)
);
CREATE INDEX IF NOT EXISTS fills_agent_symbol ON fills (agent, symbol, filled_at);
CREATE INDEX IF NOT EXISTS fills_order ON fills (order_id);

-- First-in-first-out: which buy each sale closed. trade_id is the holding it is of (src/day-trades.js), null for what an
-- adjustment bought or sold (is_adjustment) and for a sale of less than a millionth of a share that was left over.
CREATE TABLE IF NOT EXISTS lots (
  agent text NOT NULL,
  buy_fill_id text NOT NULL,
  sell_fill_id text NOT NULL,
  symbol text NOT NULL,
  qty numeric NOT NULL,
  buy_price numeric NOT NULL,
  sell_price numeric NOT NULL,
  cost_usd numeric NOT NULL,
  proceeds_usd numeric NOT NULL,
  pnl_usd numeric NOT NULL,
  opened_at timestamptz NOT NULL,
  closed_at timestamptz NOT NULL,
  held_ms bigint NOT NULL,
  buy_order_id text,
  sell_order_id text,
  plan_entry_id text,
  kind text,
  exit_reason text,
  is_adjustment boolean NOT NULL,
  trade_id text,
  trade_opened_at timestamptz,
  trade_closed_at timestamptz,
  trade_is_adjusted boolean NOT NULL,
  PRIMARY KEY (agent, buy_fill_id, sell_fill_id)
);
CREATE INDEX IF NOT EXISTS lots_agent_closed ON lots (agent, closed_at);
CREATE INDEX IF NOT EXISTS lots_trade ON lots (trade_id);
CREATE INDEX IF NOT EXISTS lots_symbol ON lots (symbol, closed_at);

-- One row per daily report. A figure that the report does not have is null, not 0.
CREATE TABLE IF NOT EXISTS sleeve_daily (
  agent text NOT NULL,
  day text NOT NULL,
  sleeve_equity_usd numeric,
  sleeve_cash_usd numeric,
  realized_usd numeric,
  unrealized_usd numeric,
  day_pnl_usd numeric,
  spy_day_return numeric,
  spy_return_since_start numeric,
  claude_usd numeric,
  payload jsonb NOT NULL,
  PRIMARY KEY (agent, day)
);

CREATE TABLE IF NOT EXISTS events (
  id text PRIMARY KEY,
  agent text NOT NULL,
  file text NOT NULL,
  line_offset bigint NOT NULL,
  line_hash text NOT NULL,
  generation integer NOT NULL,
  ts timestamptz,
  event text NOT NULL,
  category text NOT NULL,
  symbol text,
  cycle_id text,
  is_dry boolean NOT NULL,
  payload jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS events_agent_ts ON events (agent, ts);
CREATE INDEX IF NOT EXISTS events_category_ts ON events (category, ts);
CREATE INDEX IF NOT EXISTS events_symbol_ts ON events (symbol, ts);

-- How far each file was read. content_hash is of everything before byte_offset (so of its last line, too).
CREATE TABLE IF NOT EXISTS sync_state (
  agent text NOT NULL,
  file text NOT NULL,
  inode text NOT NULL,
  size bigint NOT NULL,
  mtime_ns text NOT NULL,
  byte_offset bigint NOT NULL,
  content_hash text NOT NULL,
  line_hash text NOT NULL,
  generation integer NOT NULL,
  synced_at timestamptz NOT NULL,
  PRIMARY KEY (agent, file)
);
