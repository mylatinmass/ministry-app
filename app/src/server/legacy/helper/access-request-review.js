const { existingMemberEligibility } = require("./existing-member-eligibility")

const existingRequesterEligibility = `
  ${existingMemberEligibility("account")}
  AND (
    (account.username IS NOT NULL AND account.password_hash IS NOT NULL)
    OR EXISTS (
      SELECT 1 FROM ministry_members membership
      JOIN ministries ministry ON ministry.id = membership.ministry_id
      WHERE membership.user_id = account.id AND membership.status = 'active'
        AND ministry.status = 'active'
    )
  )
`

const listPendingAccessRequests = async (client, user, { countOnly = false } = {}) => {
  const globalManager = ["owner", "super_admin"].includes(user.global_role)
  const result = await client.query(
    `
      SELECT ${countOnly ? `(
        count(*) + CASE WHEN $2::BOOL THEN (
          SELECT count(*) FROM ministry_accounts account
          WHERE account.status = 'pending'
            AND EXISTS (
              SELECT 1 FROM managed_profiles profile WHERE profile.child_user_id = account.id
                AND profile.status IN ('active', 'separation_pending')
            )
            AND NOT EXISTS (
              SELECT 1 FROM ministry_profile_suppressions suppression
              WHERE suppression.user_id = account.id AND suppression.reactivated_at IS NULL
            )
        ) ELSE 0 END
      )::INT AS count` : `
        request.id, request.updated_at::TEXT AS revision, COALESCE(account.first_name, request.first_name) AS first_name,
        COALESCE(account.last_name, request.last_name) AS last_name, request.created_at,
        request.email, account.id AS existing_user_id,
        request.source_ministry_id, requested_ministry.name AS requested_ministry_name,
        event.id AS event_id, event.title AS event_title, event.ministry_id,
        event.created_by AS event_created_by,
        ARRAY(
          SELECT ministry.id FROM ministries ministry
          WHERE ministry.status = 'active'
            AND (
              event.ministry_id = ministry.id OR EXISTS (
                SELECT 1 FROM event_ministries event_ministry
                WHERE event_ministry.event_id = event.id
                  AND event_ministry.ministry_id = ministry.id
                  AND event_ministry.schedule_status <> 'cancelled'
              )
            )
        ) AS event_ministry_ids
      `}
      FROM ministry_access_requests request
      ${countOnly ? "" : `LEFT JOIN ministry_accounts account
        ON lower(btrim(account.email)) = lower(btrim(request.email))
        AND ${existingRequesterEligibility}`}
      LEFT JOIN events event ON event.id = request.source_event_id
      LEFT JOIN ministries requested_ministry ON requested_ministry.id = request.source_ministry_id
      WHERE request.status = 'pending' AND (
        $2::BOOL OR EXISTS (
          SELECT 1 FROM ministry_members membership
          JOIN ministries ministry ON ministry.id = membership.ministry_id
          WHERE membership.user_id = $1
            AND membership.status = 'active'
            AND membership.level IN ('owner', 'admin')
            AND ministry.status = 'active'
            AND (
              membership.ministry_id = request.source_ministry_id
              OR membership.ministry_id = event.ministry_id OR EXISTS (
                SELECT 1 FROM event_ministries event_ministry
                WHERE event_ministry.event_id = event.id
                  AND event_ministry.ministry_id = membership.ministry_id
                  AND event_ministry.schedule_status <> 'cancelled'
              )
            )
        )
      )
      ${countOnly ? "" : "ORDER BY request.created_at"}
    `,
    [user.id, globalManager]
  )
  return countOnly ? Number(result.rows[0].count) : result.rows
}

module.exports = { existingRequesterEligibility, listPendingAccessRequests }
