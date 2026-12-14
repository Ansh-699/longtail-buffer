-- What the Worker rations: the transactions the relayer pays for and the
-- test USDC the faucet gives out. No market data is stored here.

-- One row for each transaction the relayer co-signs.
--
-- `id` is the SHA-256 of the transaction's message, in hex: the same
-- message always asks for the same row and is counted once, and two
-- messages never share one.
-- `kind` is `open` (an account this wallet holds: it keeps the wallet's
-- place until Solana no longer shows the account, then becomes `opened`),
-- `deposit` or `close`.
-- `day` is the UTC date, `YYYY-MM-DD`; `created_at` is unix seconds.
-- `signature` is NULL from the reservation until the relayer has signed.
-- `sent` is 0 until the node did not refuse the transaction (it accepted
-- it, or its answer was lost), then 1. A row whose send is refused is
-- deleted, and only while `sent` is 0. The signature is given out only for
-- a row with `sent` 1, and such a row is never deleted.
CREATE TABLE relays (
  id         TEXT PRIMARY KEY,
  owner      TEXT NOT NULL,
  kind       TEXT NOT NULL,
  day        TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  signature  TEXT,
  sent       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX relays_by_day ON relays (day, owner);
CREATE INDEX relays_by_owner ON relays (owner, kind);

-- One row for each grant of test USDC: one per wallet per UTC day.
-- `signature` is NULL from the reservation until the faucet has signed;
-- a row whose send is refused is deleted.
CREATE TABLE grants (
  owner      TEXT NOT NULL,
  day        TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  signature  TEXT,
  PRIMARY KEY (owner, day)
);
CREATE INDEX grants_by_day ON grants (day);
