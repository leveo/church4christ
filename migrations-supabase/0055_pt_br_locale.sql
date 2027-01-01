-- Split Brazilian Portuguese (`pt-BR`) from European Portuguese (`pt`).
-- D1 twin: migrations/0061_pt_br_locale.sql.
--
-- Until this migration the only Portuguese the site could show was Brazilian, stored as
-- `pt`. Everything stored as `pt` is therefore Brazilian and becomes `pt-BR` here, once.
-- Afterwards `pt` means European Portuguese.
--
-- The settings row `locale.portuguese_split` makes that happen only once. It is
-- `migrating_*` while this file runs and ends as
--   catch_up  the site offered Portuguese, or has it in a page or menu: the first request of
--             the new version moves page layouts and menus, and rows that the previous version
--             still stored as `pt` in between, then sets `done` (src/lib/portugueseSplit.ts);
--   done      nothing is left to move.
-- Every statement below checks it, so running this file again changes nothing, also when the
-- site has stored European `pt` text since.
--
-- Where a `pt-BR` value already exists beside the `pt` one, it stays and so does the `pt`
-- one: nothing is overwritten or deleted.
--
-- Page layouts and menus wait for that first request because the previous version refuses a
-- whole layout or menu with a language it does not know: pages would be empty in every
-- language until the deployment.
--
-- Three tables keep `pt`, because their rows cannot change once written (triggers refuse it,
-- and a digest covers the language): identity_giving_checkout_continuations,
-- identity_registration_continuations and identity_recovery_notification_outbox. The
-- application reads `pt` there as Brazilian while the site does not offer European Portuguese.
--
-- Run this file in one transaction, as `npm run db:migrate:supabase` does. If it was run statement by
-- statement and stopped in between, two triggers on `people` may still be off. Turn them on again:
--   ALTER TABLE people ENABLE TRIGGER person_merge_risk_writer_people;
--   ALTER TABLE people ENABLE TRIGGER identity_person_canonical_keys_sync;

INSERT INTO supported_locales (code) VALUES ('pt-BR') ON CONFLICT (code) DO NOTHING;

INSERT INTO settings (key, value)
SELECT 'locale.portuguese_split',
  CASE WHEN EXISTS (
    SELECT 1 FROM settings e WHERE e.key = 'locale.enabled' AND replace(e.value, '"pt"', '') <> e.value
  ) OR EXISTS (
    SELECT 1 FROM settings n WHERE n.key = 'nav.items' AND replace(n.value, '"pt":', '') <> n.value
  ) OR EXISTS (
    SELECT 1 FROM campus_settings n WHERE n.key = 'nav.items' AND replace(n.value, '"pt":', '') <> n.value
  ) OR EXISTS (
    SELECT 1 FROM custom_pages c WHERE replace(c.layout_json, '"pt":', '') <> c.layout_json
  ) THEN 'migrating_catch_up' ELSE 'migrating_done' END
WHERE NOT EXISTS (SELECT 1 FROM settings s WHERE s.key = 'locale.portuguese_split');

-- Until the deployment, the previous version offers these people no Portuguese and stores no language
-- when their profile is saved. The first request of the new version gives it back to those who have none.
INSERT INTO settings (key, value)
SELECT 'locale.portuguese_people', (SELECT json_agg(p.id)::text FROM people p WHERE p.lang = 'pt')
WHERE EXISTS (SELECT 1 FROM people p WHERE p.lang = 'pt')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value = 'migrating_catch_up')
ON CONFLICT (key) DO NOTHING;

-- The language of a person or of something a person sent in.
-- Two triggers fire for every updated person, whatever changed. One takes a lock per person
-- until the end of the transaction, which fails for some thousand people ("out of shared
-- memory"); the other marks the keys of the duplicate check as outdated. A language matters to neither.
ALTER TABLE people DISABLE TRIGGER person_merge_risk_writer_people;
ALTER TABLE people DISABLE TRIGGER identity_person_canonical_keys_sync;
UPDATE people SET lang = 'pt-BR' WHERE lang = 'pt'
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
ALTER TABLE people ENABLE TRIGGER person_merge_risk_writer_people;
ALTER TABLE people ENABLE TRIGGER identity_person_canonical_keys_sync;
UPDATE newcomer_submissions SET locale = 'pt-BR' WHERE locale = 'pt'
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE pledges SET locale = 'pt-BR' WHERE locale = 'pt'
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE prayer_sheets SET locale = 'pt-BR' WHERE locale = 'pt'
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE registrations SET locale = 'pt-BR' WHERE locale = 'pt'
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE testimonies SET locale = 'pt-BR' WHERE locale = 'pt'
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');

-- Translations, one row per language.
UPDATE announcement_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM announcement_i18n b WHERE b.announcement_id = announcement_i18n.announcement_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE custom_page_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM custom_page_i18n b WHERE b.page_id = custom_page_i18n.page_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE email_templates SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM email_templates b WHERE b.template_key = email_templates.template_key AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE event_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM event_i18n b WHERE b.event_id = event_i18n.event_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE fund_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM fund_i18n b WHERE b.fund_id = fund_i18n.fund_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE ministry_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM ministry_i18n b WHERE b.ministry_id = ministry_i18n.ministry_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE mission_trip_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM mission_trip_i18n b WHERE b.trip_id = mission_trip_i18n.trip_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE newcomer_field_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM newcomer_field_i18n b WHERE b.field_id = newcomer_field_i18n.field_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE newcomer_field_option_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM newcomer_field_option_i18n b WHERE b.field_id = newcomer_field_option_i18n.field_id AND b.value = newcomer_field_option_i18n.value AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE newcomer_status_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM newcomer_status_i18n b WHERE b.status_id = newcomer_status_i18n.status_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE pledge_campaign_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM pledge_campaign_i18n b WHERE b.campaign_id = pledge_campaign_i18n.campaign_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE position_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM position_i18n b WHERE b.position_id = position_i18n.position_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE reg_event_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM reg_event_i18n b WHERE b.event_id = reg_event_i18n.event_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE reg_question_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM reg_question_i18n b WHERE b.question_id = reg_question_i18n.question_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE reg_ticket_type_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM reg_ticket_type_i18n b WHERE b.ticket_type_id = reg_ticket_type_i18n.ticket_type_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE service_type_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM service_type_i18n b WHERE b.service_type_id = service_type_i18n.service_type_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE team_i18n SET locale = 'pt-BR' WHERE locale = 'pt'
  AND NOT EXISTS (SELECT 1 FROM team_i18n b WHERE b.team_id = team_i18n.team_id AND b.locale = 'pt-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');

-- Language settings. A list that already names both loses `pt`, which was the same Brazilian text.
UPDATE settings SET value = 'pt-BR' WHERE key = 'locale.default' AND value = 'pt'
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE settings SET value = replace(value, '"pt"', '"pt-BR"')
WHERE key = 'locale.enabled' AND replace(value, '"pt-BR"', '') = value
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE settings SET value = replace(replace(replace(replace(value, '"pt", ', ''), '"pt",', ''), ', "pt"', ''), ',"pt"', '')
WHERE key = 'locale.enabled' AND replace(value, '"pt-BR"', '') <> value
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');

-- The church's name, tagline and service times, and the notes on giving statements, per language: for
-- the installation and per campus.
UPDATE settings SET key = key || '-BR' WHERE key IN ('site.name.pt', 'site.tagline.pt', 'site.service_times.pt', 'giving.statement_note.pt', 'giving.statement_no_goods.pt')
  AND NOT EXISTS (SELECT 1 FROM settings b WHERE b.key = settings.key || '-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE campus_settings SET key = key || '-BR' WHERE key IN ('site.name.pt', 'site.tagline.pt', 'site.service_times.pt', 'giving.statement_note.pt', 'giving.statement_no_goods.pt')
  AND NOT EXISTS (SELECT 1 FROM campus_settings b WHERE b.campus_id = campus_settings.campus_id AND b.key = campus_settings.key || '-BR')
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');

-- Earlier versions of content, which an editor can restore. A builder page keeps its layout as
-- JSON inside the snapshot, so the quotes there are escaped.
UPDATE revisions SET snapshot_json = replace(snapshot_json, '"pt":', '"pt-BR":')
WHERE replace(snapshot_json, '"pt":', '') <> snapshot_json AND replace(snapshot_json, '"pt-BR":', '') = snapshot_json
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE revisions SET snapshot_json = replace(snapshot_json, '\"pt\":', '\"pt-BR\":')
WHERE entity = 'custom_page' AND replace(snapshot_json, '\"pt\":', '') <> snapshot_json AND replace(snapshot_json, '\"pt-BR\":', '') = snapshot_json
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE revisions SET snapshot_json = replace(snapshot_json, '"locale":"pt"', '"locale":"pt-BR"')
WHERE entity = 'prayer_sheet'
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');

-- Saved column mappings of the people import (the language given to imported people).
UPDATE people_import_mappings SET constants_json = replace(constants_json, ':"pt"', ':"pt-BR"')
WHERE length(replace(constants_json, ':"pt"', ':"pt-BR"')) <= 4096
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');
UPDATE people_import_mappings SET enum_translations_json = replace(enum_translations_json, ':"pt"', ':"pt-BR"')
WHERE length(replace(enum_translations_json, ':"pt"', ':"pt-BR"')) <= 65536
  AND EXISTS (SELECT 1 FROM settings m WHERE m.key = 'locale.portuguese_split' AND m.value LIKE 'migrating%');

UPDATE settings SET value = replace(value, 'migrating_', '') WHERE key = 'locale.portuguese_split';
