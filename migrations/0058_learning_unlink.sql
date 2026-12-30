-- Learning: undo a participant link. Postgres twin: migrations-supabase/0052_learning_unlink.sql.
-- Learning activity events are append-only while their course is in use, and they reference the identity link
-- they were recorded under, so a link that had been synchronized once could never be removed and both the
-- provider account and the person stayed taken. Staff can now unlink a participant: the application first
-- takes the link out of 'active', then deletes its events and the link in the same batch. Events of an active
-- link stay protected exactly as before. Only the guard changes: no table, column or row is touched.

DROP TRIGGER learning_activity_events_no_delete;

CREATE TRIGGER learning_activity_events_no_delete
BEFORE DELETE ON learning_activity_events
BEGIN
  SELECT CASE WHEN
    EXISTS (SELECT 1 FROM people WHERE id = OLD.person_id) AND
    EXISTS (SELECT 1 FROM learning_identity_links WHERE id = OLD.identity_link_id AND status = 'active') AND
    EXISTS (SELECT 1 FROM learning_enrollments WHERE id = OLD.enrollment_id) AND
    EXISTS (SELECT 1 FROM learning_courses WHERE id = OLD.course_id AND deleted_at IS NULL) AND
    EXISTS (SELECT 1 FROM learning_provider_connections
      WHERE id = OLD.connection_id AND deleted_at IS NULL AND status <> 'disabled')
    THEN RAISE(ABORT, 'learning_event_append_only') END;
END;
