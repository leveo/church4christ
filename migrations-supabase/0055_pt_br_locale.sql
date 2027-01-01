-- Split Brazilian Portuguese (`pt-BR`) from European Portuguese (`pt`).
-- D1 twin: migrations/0061_pt_br_locale.sql.
-- Existing `pt` rows were Brazilian. Insert `pt-BR`, rewrite stored Brazilian
-- selections and translations to `pt-BR`, and keep `pt` for European Portuguese.

INSERT INTO supported_locales (code) VALUES ('pt-BR');

UPDATE people SET lang = 'pt-BR' WHERE lang = 'pt';

UPDATE announcement_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE custom_page_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE email_templates SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE event_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE identity_giving_checkout_continuations SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE identity_recovery_notification_outbox SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE identity_registration_continuations SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE ministry_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE mission_trip_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE newcomer_field_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE newcomer_field_option_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE newcomer_status_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE newcomer_submissions SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE pledge_campaign_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE pledges SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE position_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE prayer_sheets SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE reg_event_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE reg_question_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE reg_ticket_type_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE registrations SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE service_type_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE team_i18n SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE testimonies SET locale = 'pt-BR' WHERE locale = 'pt';
UPDATE fund_i18n SET locale = 'pt-BR' WHERE locale = 'pt';

UPDATE settings SET value = 'pt-BR' WHERE key = 'locale.default' AND value = 'pt';
UPDATE settings SET value = replace(value, '"pt"', '"pt-BR"') WHERE key = 'locale.enabled' AND position('"pt"' in value) > 0;
UPDATE settings SET key = replace(key, '.pt', '.pt-BR') WHERE key LIKE 'site.%.pt';
UPDATE settings SET value = replace(value, '"pt":', '"pt-BR":') WHERE key = 'nav.items' AND position('"pt":' in value) > 0;

UPDATE campus_settings SET key = replace(key, '.pt', '.pt-BR') WHERE key LIKE 'site.%.pt';
UPDATE campus_settings SET value = replace(value, '"pt":', '"pt-BR":') WHERE key = 'nav.items' AND position('"pt":' in value) > 0;

UPDATE custom_pages SET layout_json = replace(layout_json, '"pt":', '"pt-BR":') WHERE layout_json IS NOT NULL AND position('"pt":' in layout_json) > 0;
