-- Close browser-role access to every table, view and sequence this app has created in the public schema.
-- Postgres only: D1 has no row-level security or database roles, so there is no D1 twin.
-- Supabase can serve the public schema to browsers through its Data API. This app never uses that API: every
-- read and write goes through the server's own PostgreSQL/Hyperdrive connection. Until now only some tables were
-- closed to the API's roles; the rest, including people, giving and registration records, relied on the project's
-- default grants. This migration closes all of them the same way: row-level security on, no policies, and no
-- privileges for the anon and authenticated roles.
-- The server connects as the table owner and is unaffected: no policies, no FORCE. Tables a church created for
-- itself are not in the list and are left exactly as they are.
-- Every later migration that creates a table, view or sequence must close it in the same file;
-- test/pg/browserRoleAccess.test.ts fails otherwise.
DO $$
DECLARE
  app_tables text[] := ARRAY[
    'activity_score_config', 'activity_score_dimensions', 'announcement_i18n', 'announcements', 'audit_events',
    'availability_windows', 'blockout_dates', 'bulletin_announcements', 'bulletins', 'campus_memberships',
    'campus_modules', 'campus_settings', 'campuses', 'checkin_events', 'checkins', 'contact_owner_mutation_claims',
    'contact_ownership_events', 'contact_points', 'custom_page_i18n', 'custom_pages', 'email_log', 'email_rules',
    'email_templates', 'event_admins', 'event_i18n', 'events', 'external_ids', 'external_person_mergers',
    'fellowship_groups', 'fellowship_members', 'fellowships', 'fund_i18n', 'funds', 'gift_results', 'gifts',
    'giving_audit_events', 'giving_statement_outbox', 'group_attendance', 'group_attendance_tokens',
    'group_event_occurrences', 'group_events', 'group_files', 'group_join_requests', 'group_members',
    'group_reg_events', 'groups', 'household_contact_links', 'household_members', 'households',
    'identity_account_operations', 'identity_account_proof_uses', 'identity_account_review_cases',
    'identity_audit_events', 'identity_business_intent_receipts', 'identity_business_intents',
    'identity_business_signup_binding_assertions', 'identity_challenge_proof_uses', 'identity_challenges',
    'identity_claim_operations', 'identity_giving_checkout_continuations', 'identity_newcomer_intents',
    'identity_observations', 'identity_otp_failure_claims', 'identity_person_canonical_keys',
    'identity_provider_sync_state', 'identity_rate_limits', 'identity_recovery_cases',
    'identity_recovery_decisions', 'identity_recovery_holds', 'identity_recovery_key_config',
    'identity_recovery_notification_outbox', 'identity_recovery_notification_receipts',
    'identity_recovery_owner_snapshots', 'identity_registration_continuations', 'identity_resolution_cases',
    'identity_session_delivery_claims', 'identity_session_epoch_claims', 'identity_source_attachment_commits',
    'identity_source_attachment_receipts', 'identity_source_key_config', 'identity_source_provisional_operations',
    'identity_source_provisional_receipts', 'identity_source_records', 'identity_team_application_intents',
    'learning_activities', 'learning_activity_events', 'learning_canvas_cleanup_tasks',
    'learning_canvas_event_receipts', 'learning_canvas_oauth_states', 'learning_canvas_webhook_configs',
    'learning_courses', 'learning_enrollments', 'learning_google_cleanup_tasks',
    'learning_google_notification_receipts', 'learning_google_oauth_states', 'learning_google_registrations',
    'learning_identity_links', 'learning_programs', 'learning_provider_connections',
    'learning_provider_credentials', 'learning_resources', 'learning_submission_snapshots', 'learning_sync_runs',
    'media', 'member_message_outbox', 'member_messages', 'ministries', 'ministry_i18n', 'mission_trip_i18n',
    'mission_trip_photos', 'mission_trips', 'newcomer_activity', 'newcomer_answers', 'newcomer_field_i18n',
    'newcomer_field_option_i18n', 'newcomer_field_options', 'newcomer_fields', 'newcomer_notes',
    'newcomer_rate_limits', 'newcomer_status_i18n', 'newcomer_statuses', 'newcomer_submissions',
    'onboarding_acknowledgements', 'people', 'people_import_mappings', 'person_contact_links',
    'person_external_identities', 'person_interests', 'person_merge_approvals', 'person_merge_conflict_decisions',
    'person_merge_events', 'person_merge_execution_seals', 'person_merge_journal_row_details',
    'person_merge_mutation_receipts', 'person_merge_operations', 'person_merge_reassignment_journal',
    'person_merge_redirects', 'person_merge_reference_facts', 'person_merge_registry_keys',
    'person_merge_risk_facts', 'person_merge_risk_set_facts', 'person_merge_risk_set_seals',
    'person_merge_rollback_approvals', 'person_merge_rollback_operations', 'person_merge_rollback_receipts',
    'person_notes', 'plan_positions', 'planning_center_connections', 'planning_center_external_evidence',
    'planning_center_merge_mapping_snapshot_seals', 'planning_center_merge_mapping_snapshots',
    'planning_center_person_mappings', 'planning_center_sync_cursors', 'planning_center_sync_jobs',
    'planning_center_sync_receipts', 'planning_center_webhook_receipts', 'planning_event_coordinators',
    'planning_events', 'planning_items', 'planning_notification_rules', 'planning_session_people',
    'planning_sessions', 'plans', 'pledge_campaign_i18n', 'pledge_campaigns', 'pledge_events',
    'pledge_installments', 'pledges', 'position_i18n', 'positions', 'prayer_activity', 'prayer_items',
    'prayer_requests', 'prayer_sheets', 'recurring_gifts', 'reg_activity', 'reg_answers', 'reg_attendee_answers',
    'reg_attendee_tags', 'reg_attendees', 'reg_checkins', 'reg_event_access', 'reg_event_i18n', 'reg_events',
    'reg_group_members', 'reg_groups', 'reg_outbox', 'reg_question_i18n', 'reg_questions', 'reg_room_assignments',
    'reg_room_types', 'reg_rooms', 'reg_table_seats', 'reg_tables', 'reg_tags', 'reg_ticket_type_i18n',
    'reg_ticket_types', 'reg_venues', 'registrations', 'revisions', 'roster_assignments', 'sermons',
    'service_attendance', 'service_checkin_link_state', 'service_type_checkin_events', 'service_type_i18n',
    'service_types', 'settings', 'sms_log', 'sms_settings', 'stripe_customers', 'supported_locales',
    'team_applications', 'team_i18n', 'team_members', 'teams', 'testimonies', 'tokens', 'verified_contact_owners',
    'workflow_runs', 'workflow_tasks', 'workflow_templates'
  ];
  -- Views run with their owner's rights, so row-level security on the tables underneath does not protect them.
  app_views text[] := ARRAY['person_merge_live_risk_set', 'person_merge_operation_sides'];
  client_roles text[] := ARRAY(SELECT rolname::text FROM pg_roles WHERE rolname IN ('anon', 'authenticated'));
  client_role text;
  relation text;
BEGIN
  -- scripts/db/migrate-supabase.mjs creates its bookkeeping table before the first migration.
  IF to_regclass('_migrations') IS NOT NULL THEN
    app_tables := app_tables || '_migrations'::text;
  END IF;

  FOREACH relation IN ARRAY app_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', relation);
  END LOOP;

  FOREACH client_role IN ARRAY client_roles LOOP
    FOREACH relation IN ARRAY app_tables || app_views LOOP
      EXECUTE format('REVOKE ALL ON TABLE %I FROM %I', relation, client_role);
    END LOOP;
    -- The id sequences that belong to those tables.
    FOR relation IN
      SELECT DISTINCT d.objid::regclass::text
      FROM pg_depend d
      JOIN pg_class s ON s.oid = d.objid AND s.relkind = 'S'
      WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
        AND d.deptype IN ('a', 'i')
        AND d.refobjid IN (SELECT to_regclass(quote_ident(name))::oid FROM unnest(app_tables) AS name)
    LOOP
      EXECUTE format('REVOKE ALL ON SEQUENCE %s FROM %I', relation, client_role);
    END LOOP;
  END LOOP;
END
$$;
