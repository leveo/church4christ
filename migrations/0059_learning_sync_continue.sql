-- Learning: say more about what a synchronization left out. Postgres twin: migrations-supabase/0053_learning_sync_continue.sql.
-- unknown_audience_count: items left out because the provider did not say who may see them. They used to be part
-- of withheld_count, which now counts only items that are known not to be for the whole class.
-- postponed_count: linked people whose assignment status did not fit in the run any more. They keep the status
-- that was stored before, and the next run starts with them.
-- continue_from: where that next run starts in the list of linked people, which is ordered by people.id. It is
-- a position and not a reference: a person who was removed meanwhile only moves the start to the next one.
-- Earlier runs start at 0 and NULL.

ALTER TABLE learning_sync_runs ADD COLUMN unknown_audience_count INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(unknown_audience_count) = 'integer' AND unknown_audience_count BETWEEN 0 AND 100000);
ALTER TABLE learning_sync_runs ADD COLUMN postponed_count INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(postponed_count) = 'integer' AND postponed_count BETWEEN 0 AND 100000);
ALTER TABLE learning_sync_runs ADD COLUMN continue_from INTEGER
  CHECK (continue_from IS NULL OR (typeof(continue_from) = 'integer' AND continue_from > 0));
