-- Learning: undo a participant link. Postgres twin: migrations-supabase/0052_learning_unlink.sql.
-- Learning activity events are append-only while their course is in use, and they reference the identity link
-- they were recorded under, so a link that had been synchronized once could never be removed and both the
-- provider account and the person stayed taken. Staff can now unlink a participant: the application first
-- sets the link to 'disabled', then deletes its events and the link in the same batch. Events of a link in
-- any other state stay protected exactly as before.
--
-- A synchronization also counts what it left out: rows it could not read, and items that are not for the
-- whole class. Both counts belong to the run that made them and start at 0 for earlier runs.

DROP TRIGGER learning_activity_events_no_delete;

CREATE TRIGGER learning_activity_events_no_delete
BEFORE DELETE ON learning_activity_events
BEGIN
  SELECT CASE WHEN
    EXISTS (SELECT 1 FROM people WHERE id = OLD.person_id) AND
    EXISTS (SELECT 1 FROM learning_identity_links WHERE id = OLD.identity_link_id AND status <> 'disabled') AND
    EXISTS (SELECT 1 FROM learning_enrollments WHERE id = OLD.enrollment_id) AND
    EXISTS (SELECT 1 FROM learning_courses WHERE id = OLD.course_id AND deleted_at IS NULL) AND
    EXISTS (SELECT 1 FROM learning_provider_connections
      WHERE id = OLD.connection_id AND deleted_at IS NULL AND status <> 'disabled')
    THEN RAISE(ABORT, 'learning_event_append_only') END;
END;

ALTER TABLE learning_sync_runs ADD COLUMN skipped_count INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(skipped_count) = 'integer' AND skipped_count BETWEEN 0 AND 100000);
ALTER TABLE learning_sync_runs ADD COLUMN withheld_count INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(withheld_count) = 'integer' AND withheld_count BETWEEN 0 AND 100000);
