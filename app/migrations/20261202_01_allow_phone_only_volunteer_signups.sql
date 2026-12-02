ALTER TABLE responsibility_assignments
  ADD CONSTRAINT responsibility_assignments_contact_identity_check
  CHECK (
    user_id IS NOT NULL
    OR (
      COALESCE(btrim(volunteer_name), '') <> ''
      AND (
        COALESCE(btrim(volunteer_email), '') <> ''
        OR COALESCE(btrim(volunteer_phone), '') <> ''
      )
    )
  );

ALTER TABLE responsibility_assignments
  DROP CONSTRAINT responsibility_assignments_identity_check;
