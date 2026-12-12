-- The beta waitlist. One row per address; nothing else about the visitor.
CREATE TABLE IF NOT EXISTS waitlist (
  email TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL,
  consent_version TEXT NOT NULL
);
