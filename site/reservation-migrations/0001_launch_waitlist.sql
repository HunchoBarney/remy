CREATE TABLE IF NOT EXISTS launch_waitlist (
  email TEXT NOT NULL COLLATE NOCASE PRIMARY KEY,
  created_at TEXT NOT NULL,
  pay_intent TEXT NOT NULL CHECK (pay_intent IN ('yes', 'maybe', 'no')),
  devices TEXT,
  fair_price REAL CHECK (fair_price IS NULL OR pay_intent = 'maybe'),
  utm TEXT,
  reserve_token_hash TEXT NOT NULL UNIQUE,
  reserved_at TEXT,
  plan TEXT CHECK (plan IN ('remy', 'pro', 'max')),
  CHECK ((reserved_at IS NULL) = (plan IS NULL))
);
