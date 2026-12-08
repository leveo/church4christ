-- Text message (SMS) notifications. Postgres twin: migrations-supabase/0049_sms.sql.
-- A member chooses to receive texts on their profile (sms_opt_in, with the time they agreed). Nobody is
-- opted in by an upgrade. sms_settings is installation-wide (one provider for every campus, because the
-- provider secrets are Worker secrets), so it is deliberately not campus-scoped. sms_log mirrors email_log
-- and carries campus_id like every other tenant table (a plain column with a default, no foreign key).

ALTER TABLE people ADD COLUMN sms_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (sms_opt_in IN (0,1));
ALTER TABLE people ADD COLUMN sms_opt_in_at TEXT;

CREATE TABLE sms_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE sms_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  to_phone TEXT NOT NULL,
  person_id INTEGER,
  kind TEXT NOT NULL,
  detail TEXT,
  provider TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('sent','failed','devlog')),
  provider_ref TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  campus_id INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX idx_sms_log_created ON sms_log(created_at);
