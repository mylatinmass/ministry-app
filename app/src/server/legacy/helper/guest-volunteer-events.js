const normalizePhone = (value) => {
  const digits = `regexp_replace(COALESCE(${value}, ''), '[^0-9]', '', 'g')`
  return `CASE WHEN length(${digits}) = 11 AND left(${digits}, 1) = '1'
    THEN right(${digits}, 10) ELSE ${digits} END`
}

const matchesContact = (account) => `(
  (guest.email <> '' AND guest.email = ${account}.email)
  OR (length(guest.phone) >= 7 AND guest.phone = ${account}.phone)
)`

// A public form supplies contact information without authenticating the guest.
// Use it only to display the signup on that person's calendar. Leave the
// assignment, original contact permissions, and membership records untouched.
const guestVolunteerCalendarAssignments = `
  WITH contact_accounts AS (
    SELECT account.id, account.first_name, account.last_name,
      lower(btrim(COALESCE(account.email, ''))) AS email,
      ${normalizePhone("COALESCE(NULLIF(btrim(account.phone), ''), account.telephone)")} AS phone
    FROM ministry_accounts account
    WHERE account.status = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM ministry_profile_suppressions suppression
        WHERE suppression.user_id = account.id AND suppression.reactivated_at IS NULL
      )
  ),
  guest_signups AS (
    SELECT signup.event_id, signup.responsibility_id, signup.status,
      responsibility.name AS responsibility_name, responsibility.relative_start_minutes,
      lower(btrim(COALESCE(signup.volunteer_email, ''))) AS email,
      ${normalizePhone("signup.volunteer_phone")} AS phone
    FROM responsibility_assignments signup
    JOIN event_responsibilities responsibility ON responsibility.id = signup.responsibility_id
    JOIN events event ON event.id = signup.event_id
    WHERE signup.user_id IS NULL AND signup.signup_source = 'public_link'
      AND signup.status IN ('interested', 'pending', 'assigned', 'confirmed', 'completed')
      AND responsibility.is_public_assignment AND responsibility.status <> 'cancelled'
      AND event.status IN ('published', 'completed')
      AND COALESCE(event.visibility, 'public') <> 'private'
      AND event.participation_type IN ('volunteers', 'both')
  )
  SELECT DISTINCT guest.event_id, subject.id AS user_id, subject.first_name,
    subject.last_name, guest.status, guest.responsibility_name, guest.relative_start_minutes
  FROM contact_accounts subject
  JOIN guest_signups guest ON ${matchesContact("subject")}
  WHERE (
    subject.id = $1 OR EXISTS (
      SELECT 1 FROM managed_profiles managed
      WHERE managed.guardian_user_id = $1 AND managed.child_user_id = subject.id
        AND managed.status IN ('active', 'separation_pending')
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM contact_accounts other
    WHERE other.id <> subject.id AND ${matchesContact("other")}
  )
  AND NOT EXISTS (
    SELECT 1 FROM responsibility_assignments account_signup
    WHERE account_signup.responsibility_id = guest.responsibility_id AND account_signup.user_id = subject.id
      AND account_signup.status IN ('interested', 'pending', 'assigned', 'confirmed', 'change_requested', 'completed')
  )
`

module.exports = { guestVolunteerCalendarAssignments }
