-- Text message (SMS) notifications. Postgres twin: migrations-supabase/0049_sms.sql.
-- A member chooses to receive texts on their profile (sms_opt_in, with the time they agreed) and picks which
-- kinds of notice may come by text (sms_topics, a comma list such as 'announcement,planning'). Nobody is
-- opted in by an upgrade. sms_settings is installation-wide (one provider for every campus, because the
-- provider secrets are Worker secrets), so it is deliberately not campus-scoped. sms_log mirrors email_log
-- and carries campus_id like every other tenant table (a plain column with a default, no foreign key).

ALTER TABLE people ADD COLUMN sms_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (sms_opt_in IN (0,1));
ALTER TABLE people ADD COLUMN sms_opt_in_at TEXT;
ALTER TABLE people ADD COLUMN sms_topics TEXT NOT NULL DEFAULT '';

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

-- Announcements staff send to the congregation by email and, for people who opted in, by text. One row per
-- message; one outbox row per recipient and channel, drained by the request that queued it and then by the
-- hourly cron (like reg_outbox). person_id and created_by are plain columns, like sms_log.person_id: the
-- outbox is a delivery record, not an identity reference.
CREATE TABLE member_messages (
  id INTEGER PRIMARY KEY,
  campus_id INTEGER NOT NULL DEFAULT 1,
  audience TEXT NOT NULL CHECK (audience IN ('members','regulars','everyone')),
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  text_body TEXT NOT NULL DEFAULT '',
  email_count INTEGER NOT NULL DEFAULT 0,
  text_count INTEGER NOT NULL DEFAULT 0,
  text_segments INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_member_messages_created ON member_messages(created_at);

CREATE TABLE member_message_outbox (
  id INTEGER PRIMARY KEY,
  campus_id INTEGER NOT NULL DEFAULT 1,
  message_id INTEGER NOT NULL REFERENCES member_messages(id) ON DELETE CASCADE,
  person_id INTEGER NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email','text')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed','skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at TEXT,
  sent_at TEXT,
  UNIQUE (message_id, person_id, channel)
);
CREATE INDEX idx_member_message_outbox_status ON member_message_outbox(status, id);

-- Announcements stays off until an administrator turns it on in Settings -> Modules. A fresh database has no
-- module rows and no people yet, so setup's own module choices apply there (setup writes every module row, and
-- no preset includes this one). An explicit row is never changed.
INSERT INTO settings (key, value)
SELECT 'module.announcements', '0'
WHERE EXISTS (SELECT 1 FROM settings WHERE key LIKE 'module.%')
   OR EXISTS (SELECT 1 FROM people)
ON CONFLICT(key) DO NOTHING;
