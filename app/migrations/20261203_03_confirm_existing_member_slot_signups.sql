-- Honor reservations submitted through the previous member slot signup flow.
UPDATE responsibility_assignments AS assignment
SET status = 'confirmed',
    confirmed_at = COALESCE(assignment.confirmed_at, now()),
    updated_at = now()
WHERE assignment.status = 'interested'
  AND assignment.signup_source = 'member_signup'
  AND assignment.assigned_by IS NULL
  AND EXISTS (
    SELECT 1 FROM events AS event
    JOIN event_responsibilities AS responsibility ON responsibility.event_id = event.id
    WHERE event.id = assignment.event_id
      AND event.status = 'published'
      AND event.end_time > now()
      AND responsibility.id = assignment.responsibility_id
      AND responsibility.responsibility_type = 'time_slot'
      AND responsibility.assignment_mode = 'standard'
      AND responsibility.is_public_assignment = false
      AND responsibility.status <> 'cancelled'
  );
