-- Invitations to sign in. Postgres twin: migrations-supabase/0056_signin_invitations.sql.
-- A super administrator invites somebody who has a profile under People. The person confirms the address with the
-- link in the email and can then sign in. Only a hash of the link is stored. One row for each email; a profile and
-- an address have at most one open invitation. The triggers below close an open invitation when the profile or the
-- address changes, whichever part of the application changes it. Nothing is stored for existing profiles.

CREATE TABLE identity_invitations (
  id INTEGER PRIMARY KEY,
  public_id TEXT NOT NULL UNIQUE CHECK (length(public_id)=36),
  campus_id INTEGER NOT NULL DEFAULT 1 REFERENCES campuses(id),
  person_id INTEGER NOT NULL REFERENCES people(id),
  contact_point_id INTEGER NOT NULL REFERENCES contact_points(id),
  invited_by_person_id INTEGER NOT NULL REFERENCES people(id),
  token_hash TEXT NOT NULL CHECK (length(token_hash)=64),
  household_ids TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','confirmed','closed')),
  close_reason TEXT CHECK (close_reason IS NULL OR close_reason IN ('replaced','withdrawn','not_sent','profile_changed','address_in_use','recovery','signup_review')),
  closed_by_person_id INTEGER REFERENCES people(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at TEXT,
  expires_at TEXT NOT NULL,
  closed_at TEXT,
  CHECK ((state='open')=(closed_at IS NULL)),
  CHECK ((state='closed')=(close_reason IS NOT NULL))
);
CREATE UNIQUE INDEX idx_identity_invitations_open_person ON identity_invitations(person_id) WHERE state='open';
CREATE UNIQUE INDEX idx_identity_invitations_open_contact ON identity_invitations(contact_point_id) WHERE state='open';
CREATE INDEX idx_identity_invitations_person ON identity_invitations(person_id,id);
CREATE INDEX idx_identity_invitations_campus ON identity_invitations(campus_id,created_at);

-- A closed or confirmed invitation never opens again.
CREATE TRIGGER identity_invitations_final BEFORE UPDATE OF state ON identity_invitations
WHEN OLD.state<>'open' AND NEW.state<>OLD.state
BEGIN SELECT RAISE(ABORT,'identity_invitation_final'); END;

-- Switched off, deleted, merged (on either side), given a login in another way, or with another address.
CREATE TRIGGER identity_invitations_person_changed AFTER UPDATE OF active,deleted_at,identity_state,merged_into_person_id,email ON people
WHEN (NEW.active<>1 AND OLD.active=1) OR (NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL)
  OR NEW.identity_state<>OLD.identity_state OR NEW.email<>OLD.email
  OR (NEW.merged_into_person_id IS NOT NULL AND OLD.merged_into_person_id IS NULL)
BEGIN
  UPDATE identity_invitations SET state='closed',close_reason='profile_changed',closed_at=datetime('now')
  WHERE state='open' AND (person_id=NEW.id OR person_id=NEW.merged_into_person_id);
END;

-- The address or the profile has an account now.
CREATE TRIGGER identity_invitations_owner_added AFTER INSERT ON verified_contact_owners
BEGIN
  UPDATE identity_invitations SET state='closed',close_reason='address_in_use',closed_at=datetime('now')
  WHERE state='open' AND (person_id=NEW.person_id OR contact_point_id=NEW.contact_point_id);
END;

CREATE TRIGGER identity_invitations_recovery_opened AFTER INSERT ON identity_recovery_cases
WHEN NEW.state='open'
BEGIN
  UPDATE identity_invitations SET state='closed',close_reason='recovery',closed_at=datetime('now')
  WHERE state='open' AND (person_id=NEW.person_id OR contact_point_id=NEW.contact_point_id);
END;

-- A sign-up with the address waits under "Sign-ups to check", or staff decided about it. Registrations and gifts
-- of a guest are not in that list and change nothing here.
CREATE TRIGGER identity_invitations_review_opened AFTER INSERT ON identity_account_review_cases
WHEN NEW.state='open'
BEGIN
  UPDATE identity_invitations SET state='closed',close_reason='signup_review',closed_at=datetime('now')
  WHERE state='open' AND contact_point_id IN (SELECT c.contact_point_id FROM identity_account_operations op
    JOIN identity_challenges c ON c.id=op.challenge_id
    WHERE op.operation_id=NEW.operation_id AND op.kind='signup' AND NOT EXISTS (SELECT 1 FROM identity_business_intents g
      WHERE g.signup_operation_id=op.operation_id AND g.kind IN ('registration','giving_checkout')));
END;
CREATE TRIGGER identity_invitations_review_decided AFTER UPDATE OF state ON identity_account_review_cases
WHEN NEW.state<>OLD.state
BEGIN
  UPDATE identity_invitations SET state='closed',close_reason='signup_review',closed_at=datetime('now')
  WHERE state='open' AND contact_point_id IN (SELECT c.contact_point_id FROM identity_account_operations op
    JOIN identity_challenges c ON c.id=op.challenge_id
    WHERE op.operation_id=NEW.operation_id AND op.kind='signup' AND NOT EXISTS (SELECT 1 FROM identity_business_intents g
      WHERE g.signup_operation_id=op.operation_id AND g.kind IN ('registration','giving_checkout')));
END;

-- Keep the identity merge inventory exhaustive: the history of an invitation stays with the profile that was invited.
DROP TRIGGER person_merge_registry_keys_append_only_insert;
INSERT INTO person_merge_registry_keys(reference_key,policy) VALUES
  ('identity_invitations.person_id','historical_preserve'),
  ('identity_invitations.invited_by_person_id','historical_preserve'),
  ('identity_invitations.closed_by_person_id','historical_preserve');
CREATE TRIGGER person_merge_registry_keys_append_only_insert BEFORE INSERT ON person_merge_registry_keys
BEGIN SELECT RAISE(ABORT,'person_merge_registry_keys_append_only'); END;
