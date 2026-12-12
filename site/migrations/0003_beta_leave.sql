ALTER TABLE waitlist ADD COLUMN leave_token_hash TEXT;
CREATE UNIQUE INDEX waitlist_leave_token_hash ON waitlist (leave_token_hash)
  WHERE leave_token_hash IS NOT NULL;
