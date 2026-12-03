-- The optional answer to "Besides your Mac, what would you want Remy to run
-- first?", given with the invite request. Null when they skip it.
ALTER TABLE waitlist ADD COLUMN wants TEXT;
