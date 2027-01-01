-- Sign-up: compare a new account by its verified email address only. D1 twin: migrations/0060_signup_email_guard.sql.
-- A sign-up no longer waits for a check that nobody can finish. The guard on a new account keeps every check for
-- a profile, a household or a verified owner with the address (also ended or deleted ones), for a name and email
-- index that is not up to date, and for a record that is linked to a person or comes from another system.
-- Earlier gifts and registrations stay where they are. This replaces only the trigger: no table or row changes.

CREATE OR REPLACE FUNCTION identity_signup_create_clean_guard_fn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(NEW.challenge_id);
  -- Every link to an address takes this lock too (0031), so the check below also sees a link that was still being saved.
  -- The account takes it anyway for its own link, one statement later: no lock and no order of locks is new.
  IF NEW.proof_category='signup_create' THEN PERFORM pg_advisory_xact_lock(NEW.contact_point_id); END IF;
  IF NEW.proof_category='signup_create' AND EXISTS (
  SELECT 1 FROM identity_account_operations op
  JOIN identity_challenges c ON c.id=op.challenge_id
  JOIN contact_points cp ON cp.id=c.contact_point_id
  WHERE op.operation_id=NEW.operation_id AND (
    EXISTS (SELECT 1 FROM verified_contact_owners o WHERE o.contact_point_id=cp.id)
    OR EXISTS (SELECT 1 FROM person_contact_links l WHERE l.contact_point_id=cp.id)
    OR EXISTS (SELECT 1 FROM household_contact_links h WHERE h.contact_point_id=cp.id)
    OR EXISTS (SELECT 1 FROM identity_person_canonical_keys k WHERE k.is_current=0 OR k.normalization_version<>1)
    OR EXISTS (SELECT 1 FROM identity_person_canonical_keys k WHERE k.normalization_version=1 AND k.is_current=1
      AND k.person_id<>op.reserved_person_id AND k.legacy_email_key=cp.normalized_value)
    OR EXISTS (
      SELECT 1 FROM identity_observations x WHERE x.id<>op.observation_id AND x.normalized_email=cp.normalized_value
        AND (x.linked_person_id IS NOT NULL
          OR x.source NOT IN ('signup','giving','registration','team','group','newcomer','import'))
        AND NOT EXISTS (
          SELECT 1 FROM identity_business_intents bi
          JOIN identity_source_records s ON s.id=bi.source_record_id
          WHERE bi.signup_operation_id=op.operation_id AND bi.campus_id=op.campus_id AND s.observation_id=x.id
        )
    )
  )
  ) THEN
    RAISE EXCEPTION 'identity_signup_review_required';
  END IF;
  RETURN NEW;
END;
$$;
