const { connectionColumns, independentAccount, connected } = require("./helper/member-channels")
const { normalizeAccessCode, isAccessCode } = require("./helper/ministry-access-links")
const { existingRequesterEligibility, listPendingAccessRequests } = require("./helper/access-request-review")
const { Client } = require("pg")
const { createGatsbyHandler } = require("./helper/gatsby-function-adapter")
const { existingMemberEligibility } = require("./helper/existing-member-eligibility")
const {
  getMinistryIdentityContext,
  getMinistryTokenPayload,
} = require("./helper/ministry-auth")
const {
  INVITATION_LIFETIME_DAYS,
  buildInvitationUrl,
  createInvitationToken,
  hashInvitationToken,
  isValidEmail,
  normalizeEmail,
} = require("./helper/ministry-invitations")
const {
  sendMinistryAccessDecisionEmail, rejectionReason, notifyRejection,
  sendMinistryInvitationEmail,
} = require("./helper/ministry-invitation-email")
const {
  queueKlaviyoProfileSync,
} = require("./helper/klaviyo-profile-sync")
const {
  restoreMinistryLeaveAssignments,
} = require("./helper/ministry-leave-assignments")

const jsonResponse = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
})

const parseBody = (event) => {
  try {
    return JSON.parse(event.body || "{}")
  } catch (error) {
    return null
  }
}

const isGlobalManager = (user) =>
  ["owner", "super_admin"].includes(user.global_role)

const getManagedMinistries = async (client, user) => {
  const result = isGlobalManager(user)
    ? await client.query(
        `SELECT id, name, slug FROM ministries WHERE status = 'active' ORDER BY name`
      )
    : await client.query(
        `
          SELECT m.id, m.name, m.slug
          FROM ministry_members mm
          JOIN ministries m ON m.id = mm.ministry_id
          WHERE mm.user_id = $1
            AND mm.status = 'active'
            AND mm.level IN ('owner', 'admin')
            AND m.status = 'active'
          ORDER BY m.name
        `,
        [user.id]
      )

  return result.rows
}

const transferDestinations = async client =>
  (await client.query("SELECT id, name FROM ministries WHERE status = 'active' ORDER BY name")).rows

const canManageMinistry = (managedMinistries, ministryId) =>
  managedMinistries.some((ministry) => ministry.id === ministryId)

const cleanText = (value, maximum = 1000) =>
  typeof value === "string" ? value.trim().slice(0, maximum) : ""

const summarizeReliabilityEvents = (sourceEvents) => {
  const events = [...sourceEvents].sort(
    (a, b) => new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime()
  )
  let score = 100
  for (const item of events) {
    score = Math.max(0, Math.min(100, score + item.delta))
  }
  const recentTrend = [...events]
    .reverse()
    .slice(0, 15)
    .reduce(
      (total, item, index) => total + item.delta * (index < 5 ? 3 : 2),
      0
    )
  const lastIssue = [...events].reverse().find((item) => item.delta < 0)
  return {
    score,
    recentTrend,
    recordedEvents: events.length,
    needsFollowUp: score < 100,
    lastIssue: lastIssue
      ? {
          kind: lastIssue.kind,
          occurredAt: new Date(lastIssue.occurredAt).toISOString(),
          delta: lastIssue.delta,
          noticeHours: lastIssue.noticeHours ?? null,
        }
      : null,
  }
}

const loadReliabilitySummaries = async (client, userIds, ministryId) => {
  const result = new Map()
  if (!userIds.length) return result
  const [outcomes, cancellations] = await Promise.all([
    client.query(
      `
        SELECT assignment.user_id, assignment.id AS assignment_id,
          assignment.service_outcome,
          COALESCE(assignment.outcome_recorded_at, event.end_time) AS occurred_at
        FROM responsibility_assignments assignment
        JOIN events event ON event.id = assignment.event_id
        JOIN event_responsibilities responsibility
          ON responsibility.id = assignment.responsibility_id
        WHERE assignment.user_id = ANY($1::UUID[])
          AND COALESCE(responsibility.ministry_id, event.ministry_id) = $2
          AND assignment.service_outcome IN ('served', 'no_show')
        ORDER BY occurred_at
      `,
      [userIds, ministryId]
    ),
    client.query(
      `
        SELECT DISTINCT ON (request.assignment_id)
          request.subject_user_id AS user_id,
          request.assignment_id,
          request.created_at AS occurred_at,
          EXTRACT(EPOCH FROM (event.start_time - request.created_at)) / 3600
            AS notice_hours
        FROM assignment_change_requests request
        JOIN responsibility_assignments assignment
          ON assignment.id = request.assignment_id
        JOIN events event ON event.id = assignment.event_id
        JOIN event_responsibilities responsibility
          ON responsibility.id = assignment.responsibility_id
        WHERE request.subject_user_id = ANY($1::UUID[])
          AND COALESCE(responsibility.ministry_id, event.ministry_id) = $2
          AND request.status NOT IN ('accepted', 'cancelled', 'declined')
          AND assignment.service_outcome IS NULL
          AND (
            request.requested_by_user_id = request.subject_user_id
            OR EXISTS (
              SELECT 1 FROM managed_profiles guardian_link
              WHERE guardian_link.child_user_id = request.subject_user_id
                AND guardian_link.guardian_user_id = request.requested_by_user_id
                AND guardian_link.status = 'active'
            )
          )
        ORDER BY request.assignment_id, request.created_at DESC
      `,
      [userIds, ministryId]
    ),
  ])
  const byUser = new Map()
  const append = (userId, item) => {
    const items = byUser.get(userId) || []
    items.push(item)
    byUser.set(userId, items)
  }
  for (const row of outcomes.rows) {
    append(row.user_id, {
      occurredAt: row.occurred_at,
      delta: row.service_outcome === "served" ? 1 : -10,
      kind: row.service_outcome,
    })
  }
  for (const row of cancellations.rows) {
    const noticeHours = Math.max(0, Number(row.notice_hours || 0))
    append(row.user_id, {
      occurredAt: row.occurred_at,
      delta: noticeHours < 24 ? -5 : noticeHours < 48 ? -3 : -1,
      kind: "cancellation",
      noticeHours,
    })
  }
  for (const userId of userIds) {
    result.set(userId, summarizeReliabilityEvents(byUser.get(userId) || []))
  }
  return result
}

const cleanIconKey = (value) => {
  const iconKey = cleanText(value, 64)
  return /^[a-z0-9-]+$/.test(iconKey) ? iconKey : null
}

const hasParticipationHistory = async (client, userId) => {
  const result = await client.query(
    `
      SELECT
        EXISTS (SELECT 1 FROM ministry_members WHERE user_id = $1)
          AS has_ministry_history,
        EXISTS (SELECT 1 FROM responsibility_assignments WHERE user_id = $1)
          AS has_assignment_history
    `,
    [userId]
  )
  return Boolean(
    result.rows[0]?.has_ministry_history ||
      result.rows[0]?.has_assignment_history
  )
}

const permanentlyDeleteUnusedProfile = async (client, userId) => {
  await client.query(
    `DELETE FROM managed_profile_membership_requests WHERE child_user_id = $1`,
    [userId]
  )
  await client.query(
    `DELETE FROM managed_profile_link_invitations WHERE child_user_id = $1`,
    [userId]
  )
  await client.query(
    `DELETE FROM managed_profile_separations WHERE child_user_id = $1`,
    [userId]
  )
  await client.query(
    `DELETE FROM managed_profile_audit WHERE subject_user_id = $1`,
    [userId]
  )
  await client.query(`DELETE FROM managed_profiles WHERE child_user_id = $1`, [
    userId,
  ])
  await client.query(
    `DELETE FROM ministry_profile_suppressions WHERE user_id = $1`,
    [userId]
  )
  const result = await client.query(
    `
      DELETE FROM ministry_accounts
      WHERE id = $1
        AND global_role = 'regular'
        AND NOT EXISTS (SELECT 1 FROM ministry_members WHERE user_id = $1)
        AND NOT EXISTS (
          SELECT 1 FROM responsibility_assignments WHERE user_id = $1
        )
      RETURNING id
    `,
    [userId]
  )
  return Boolean(result.rowCount)
}

const writeLevelAudit = async (
  client,
  {
    actor,
    user,
    action,
    entityType,
    entityId,
    ministryId,
    beforeData,
    afterData,
  }
) =>
  client.query(
    `
      INSERT INTO ministry_audit_log (
        actor_user_id,
        active_profile_user_id,
        action,
        entity_type,
        entity_id,
        ministry_id,
        before_data,
        after_data
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7::JSONB, $8::JSONB)
    `,
    [
      actor.id,
      user.id,
      action,
      entityType,
      entityId || null,
      ministryId,
      beforeData == null ? null : JSON.stringify(beforeData),
      afterData == null ? null : JSON.stringify(afterData),
    ]
  )

const addAutomaticGroupsForMembership = async (
  client,
  ministryId,
  userId,
  addedBy = null
) =>
  client.query(
    `
      INSERT INTO ministry_group_members (group_id, ministry_member_id, added_by)
      SELECT ministry_group.id, membership.id, $3
      FROM ministry_members membership
      JOIN ministry_groups ministry_group
        ON ministry_group.ministry_id = membership.ministry_id
       AND ministry_group.status = 'active'
       AND ministry_group.automatic_membership = true
      WHERE membership.ministry_id = $1
        AND membership.user_id = $2
        AND membership.status = 'active'
      ON CONFLICT (group_id, ministry_member_id) DO NOTHING
    `,
    [ministryId, userId, addedBy]
  )

const listMembers = async (client, user, ministryId, canAddExisting = false) => {
  const managedMinistries = await getManagedMinistries(client, user)

  if (!canManageMinistry(managedMinistries, ministryId)) {
    const membershipResult = await client.query(
      `
        SELECT
          membership.level,
          membership.can_serve,
          membership.serving_preference,
          membership.monthly_frequency_limit,
          membership.highest_level_id,
          member.automatic_assignment_monthly_limit,
          member.background_check_verified,
          member.background_check_verified_at,
          ministry_level.name AS highest_level_name,
          ministry_level.icon_key AS highest_level_icon_key,
          ministry_level.rank_order AS highest_level_rank
          ,ARRAY(
            SELECT group_member.group_id
            FROM ministry_group_members group_member
            JOIN ministry_groups ministry_group ON ministry_group.id = group_member.group_id
            WHERE group_member.ministry_member_id = membership.id AND ministry_group.status = 'active'
            ORDER BY ministry_group.sort_order, ministry_group.name
          ) AS group_ids
          ,ARRAY(
            SELECT ministry_group.name
            FROM ministry_group_members group_member
            JOIN ministry_groups ministry_group ON ministry_group.id = group_member.group_id
            WHERE group_member.ministry_member_id = membership.id AND ministry_group.status = 'active'
            ORDER BY ministry_group.sort_order, ministry_group.name
          ) AS group_names
        FROM ministry_members membership
        JOIN ministry_accounts member ON member.id = membership.user_id
        LEFT JOIN ministry_levels ministry_level
          ON ministry_level.id = membership.highest_level_id
        WHERE membership.ministry_id = $1
          AND membership.user_id = $2
          AND membership.status = 'active'
        LIMIT 1
      `,
      [ministryId, user.id]
    )
    if (!membershipResult.rowCount) {
      return jsonResponse(403, { message: "You cannot access this ministry" })
    }
    return jsonResponse(200, {
      canManage: false,
      canManageAll: false,
      ministries: [],
      members: [],
      invitations: [],
      levels: [],
      currentMembership: {
        level: membershipResult.rows[0].level,
        canServe: Boolean(membershipResult.rows[0].can_serve),
        servingPreference:
          membershipResult.rows[0].serving_preference || "prefer",
        monthlyFrequencyLimit:
          membershipResult.rows[0].monthly_frequency_limit == null
            ? null
            : Number(membershipResult.rows[0].monthly_frequency_limit),
        automaticAssignmentMonthlyLimit:
          membershipResult.rows[0].automatic_assignment_monthly_limit == null
            ? null
            : Number(
                membershipResult.rows[0].automatic_assignment_monthly_limit
              ),
        backgroundCheckVerified: Boolean(
          membershipResult.rows[0].background_check_verified
        ),
        backgroundCheckVerifiedAt:
          membershipResult.rows[0].background_check_verified_at || null,
        highestLevelId: membershipResult.rows[0].highest_level_id,
        highestLevelName: membershipResult.rows[0].highest_level_name,
        highestLevelIconKey: membershipResult.rows[0].highest_level_icon_key,
        highestLevelRank:
          Number(membershipResult.rows[0].highest_level_rank) || null,
        groupIds: membershipResult.rows[0].group_ids || [],
        groupNames: membershipResult.rows[0].group_names || [],
      },
    })
  }

  const [
    membersResult,
    groupsResult,
    groupMembersResult,
    invitationsResult,
    requestsResult,
    levelsResult,
    accessRequestsResult,
    accessLinkResult,
  ] = await Promise.all([
    client.query(
      `
        SELECT
          mm.id,
          u.id AS user_id,
          u.first_name,
          u.last_name,
          mm.level,
          mm.status,
          mm.can_serve,
          mm.serving_preference,
          mm.monthly_frequency_limit,
          mm.highest_level_id,
          u.automatic_assignment_monthly_limit,
          u.background_check_verified,
          u.background_check_verified_at,
          ministry_level.name AS highest_level_name,
          ministry_level.icon_key AS highest_level_icon_key,
          ministry_level.rank_order AS highest_level_rank,
          mm.joined_at
        FROM ministry_members mm
        JOIN ministry_accounts u ON u.id = mm.user_id
        LEFT JOIN ministry_levels ministry_level
          ON ministry_level.id = mm.highest_level_id
        WHERE mm.ministry_id = $1
          AND mm.status = 'active'
        ORDER BY
          CASE mm.level WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
          lower(u.last_name),
          lower(u.first_name)
      `,
      [ministryId]
    ),
    client.query(
      `
        SELECT id, name, description, sort_order, automatic_membership, status
        FROM ministry_groups
        WHERE ministry_id = $1 AND status = 'active'
        ORDER BY sort_order, lower(name)
      `,
      [ministryId]
    ),
    client.query(
      `
        SELECT group_member.ministry_member_id, group_member.group_id
        FROM ministry_group_members group_member
        JOIN ministry_groups ministry_group ON ministry_group.id = group_member.group_id
        WHERE ministry_group.ministry_id = $1 AND ministry_group.status = 'active'
      `,
      [ministryId]
    ),
    client.query(
      `
        SELECT
          invitation.id,
          invitation.status,
          invitation.expires_at,
          invitation.created_at,
          CASE
            WHEN $2::BOOL OR invitation.requested_by = $3
              THEN invitation.email
            ELSE NULL
          END AS recipient_email,
          concat_ws(' ', requester.first_name, requester.last_name) AS requested_by_name,
          array_agg(m.name ORDER BY m.name) AS ministry_names
        FROM ministry_invitations invitation
        JOIN ministry_invitation_items item
          ON item.invitation_id = invitation.id
        JOIN ministries m ON m.id = item.ministry_id
        JOIN ministry_accounts requester ON requester.id = invitation.requested_by
        WHERE EXISTS (
          SELECT 1
          FROM ministry_invitation_items selected_item
          WHERE selected_item.invitation_id = invitation.id
            AND selected_item.ministry_id = $1
        )
          AND invitation.status = 'pending'
        GROUP BY invitation.id, requester.id
        ORDER BY invitation.created_at DESC
      `,
      [ministryId, isGlobalManager(user), user.id]
    ),
    client.query(
      `
        SELECT request.id, request.child_user_id, request.guardian_user_id,
          child.first_name, child.last_name,
          guardian.first_name AS guardian_first_name,
          guardian.last_name AS guardian_last_name,
          request.requested_at
        FROM managed_profile_membership_requests request
        JOIN ministry_accounts child ON child.id = request.child_user_id
        JOIN ministry_accounts guardian ON guardian.id = request.guardian_user_id
        WHERE request.ministry_id = $1 AND request.status = 'pending'
        ORDER BY request.requested_at
      `,
      [ministryId]
    ),
    client.query(
      `
        SELECT id, name, description, icon_key, rank_order, status
        FROM ministry_levels
        WHERE ministry_id = $1
          AND status = 'active'
        ORDER BY rank_order
      `,
      [ministryId]
    ),
    listPendingAccessRequests(client, user).then((requests) => ({
      rows: requests.filter((request) =>
        request.source_ministry_id ? request.source_ministry_id === ministryId :
          request.event_id ? request.event_ministry_ids.includes(ministryId) : isGlobalManager(user)
      ),
    })),
    client.query(
      "SELECT code FROM ministry_access_links WHERE ministry_id = $1 AND retired_at IS NULL",
      [ministryId]
    ),
  ])

  const existingMembers = canAddExisting
    ? await client.query(
        `SELECT account.id, account.first_name, account.last_name
         FROM ministry_accounts account
         WHERE ${existingMemberEligibility("account")}
           AND NOT EXISTS (
             SELECT 1 FROM ministry_members membership
             WHERE membership.ministry_id = $1 AND membership.user_id = account.id
               AND membership.status = 'active'
           )
         ORDER BY lower(account.last_name), lower(account.first_name), account.id`,
        [ministryId]
      )
    : { rows: [] }

  const reliabilityByUser = await loadReliabilitySummaries(
    client,
    membersResult.rows.map((member) => member.user_id),
    ministryId
  )

  return jsonResponse(200, {
    canManage: true,
    canAddExisting,
    accessCode: accessLinkResult.rows[0]?.code || null,
    existingMembers: existingMembers.rows.map((member) => ({
      id: member.id,
      firstName: member.first_name,
      lastName: member.last_name,
    })),
    canManageAll: isGlobalManager(user),
    ministries: managedMinistries,
    members: membersResult.rows.map((member) => ({
      id: member.id,
      userId: member.user_id,
      firstName: member.first_name,
      lastName: member.last_name,
      level: member.level,
      status: member.status,
      canServe: member.can_serve,
      servingPreference: member.serving_preference || "prefer",
      monthlyFrequencyLimit:
        member.monthly_frequency_limit == null
          ? null
          : Number(member.monthly_frequency_limit),
      automaticAssignmentMonthlyLimit:
        !isGlobalManager(user) ||
        member.automatic_assignment_monthly_limit == null
          ? null
          : Number(member.automatic_assignment_monthly_limit),
      backgroundCheckVerified: Boolean(member.background_check_verified),
      backgroundCheckVerifiedAt: member.background_check_verified_at || null,
      highestLevelId: member.highest_level_id,
      highestLevelName: member.highest_level_name,
      highestLevelIconKey: member.highest_level_icon_key,
      highestLevelRank: Number(member.highest_level_rank) || null,
      joinedAt: member.joined_at,
      reliability: reliabilityByUser.get(member.user_id) ||
        summarizeReliabilityEvents([]),
      groupIds: groupMembersResult.rows
        .filter((row) => row.ministry_member_id === member.id)
        .map((row) => row.group_id),
    })),
    groups: groupsResult.rows.map((group) => ({
      id: group.id,
      name: group.name,
      description: group.description || "",
      sortOrder: Number(group.sort_order),
      automaticMembership: Boolean(group.automatic_membership),
      status: group.status,
    })),
    levels: levelsResult.rows.map((level) => ({
      id: level.id,
      name: level.name,
      description: level.description || "",
      iconKey: level.icon_key || "",
      rankOrder: Number(level.rank_order),
      status: level.status,
    })),
    invitations: invitationsResult.rows.map((invitation) => ({
      id: invitation.id,
      recipientEmail: invitation.recipient_email || null,
      requestedByName: invitation.requested_by_name || null,
      status: invitation.status,
      expiresAt: invitation.expires_at,
      createdAt: invitation.created_at,
      ministryNames: invitation.ministry_names,
      expired: new Date(invitation.expires_at).getTime() <= Date.now(),
    })),
    membershipRequests: requestsResult.rows.map((request) => ({
      id: request.id,
      profileId: request.child_user_id,
      firstName: request.first_name,
      lastName: request.last_name,
      guardianName: [request.guardian_first_name, request.guardian_last_name]
        .filter(Boolean)
        .join(" "),
      requestedAt: request.requested_at,
    })),
    transferMinistries: accessRequestsResult.rows.length ? await transferDestinations(client) : [],
    accessRequests: accessRequestsResult.rows.map((request) => ({
      id: request.id,
      firstName: request.first_name,
      lastName: request.last_name,
      revision: request.revision,
      requestedAt: request.created_at,
      eventTitle: request.event_title || null,
      ministryName: request.requested_ministry_name || null,
      hasExistingAccount: Boolean(request.existing_user_id),
    })),
  })
}

const createInvitation = async (
  client,
  event,
  user,
  actor,
  managedMinistries,
  body,
  accessReview
) => {
  const directLink = !accessReview && body.delivery === "link"
  const requestedUserId = body.userId?.toString().trim() || ""
  let email = normalizeEmail(body.email)
  const requestedIds = Array.from(
    new Set(
      (Array.isArray(body.ministryIds) ? body.ministryIds : [])
        .map((id) => id?.toString())
        .filter(Boolean)
    )
  )

  if (!requestedUserId && !isValidEmail(email)) {
    return jsonResponse(400, { message: "Enter a valid email address" })
  }
  if (!requestedIds.length) {
    return jsonResponse(400, { message: "Select at least one ministry" })
  }
  if (requestedIds.some((id) => !canManageMinistry(managedMinistries, id))) {
    return jsonResponse(403, {
      message: "You cannot invite to one or more selected ministries",
    })
  }

  const selectedMinistries = managedMinistries.filter((ministry) =>
    requestedIds.includes(ministry.id)
  )
  const userResult = requestedUserId
    ? await client.query(
        `
          SELECT target.id, target.email, target.username, target.password_hash, target.status
          FROM ministry_accounts target
          WHERE target.id = $1
            AND target.status = 'active'
            AND EXISTS (
              SELECT 1
              FROM ministry_members membership
              WHERE membership.user_id = target.id
                AND membership.status = 'active'
            )
            AND (
              $2::BOOL
              OR NOT EXISTS (
                SELECT 1
                FROM managed_profiles managed_profile
                WHERE managed_profile.child_user_id = target.id
                  AND managed_profile.status IN ('active', 'separation_pending')
              )
            )
          LIMIT 1
        `,
        [requestedUserId, isGlobalManager(user)]
      )
    : await client.query(
        `
          SELECT id, email, username, password_hash, status
          FROM ministry_accounts
          WHERE lower(btrim(email)) = $1
          ORDER BY
            CASE WHEN status = 'active' THEN 0 ELSE 1 END,
            CASE WHEN username IS NOT NULL AND password_hash IS NOT NULL THEN 0 ELSE 1 END,
            created_at
          LIMIT 1
        `,
        [email]
      )
  const existingUser = userResult.rows[0] || null
  if (requestedUserId && !existingUser) {
    return jsonResponse(404, { message: "Active Ministry member not found" })
  }
  if (requestedUserId) email = normalizeEmail(existingUser.email)
  if (!isValidEmail(email)) {
    return jsonResponse(409, {
      message: "This managed profile must use its guardian's ministry-request process",
    })
  }
  if (existingUser?.status === "inactive") {
    return jsonResponse(409, {
      message: "This account is inactive and cannot be invited",
    })
  }
  if (directLink && existingUser && (!existingUser.username || !existingUser.password_hash)) {
    return jsonResponse(409, {
      message: "This email is already linked to a profile. Send the invitation by email so the recipient can verify ownership.",
    })
  }
  const activeResult = existingUser
    ? await client.query(
        `
          SELECT ministry_id
          FROM ministry_members
          WHERE user_id = $1
            AND ministry_id = ANY($2::UUID[])
            AND status = 'active'
        `,
        [existingUser.id, requestedIds]
      )
    : { rows: [] }
  const activeIds = new Set(activeResult.rows.map((row) => row.ministry_id))
  const invitationMinistries = selectedMinistries.filter(
    (ministry) => !activeIds.has(ministry.id)
  )

  if (!invitationMinistries.length) {
    return jsonResponse(409, {
      message:
        "This person is already an active member of every selected ministry",
    })
  }

  const invitationIds = invitationMinistries.map((ministry) => ministry.id)
  const pendingResult = await client.query(
    `
      SELECT DISTINCT m.name
      FROM ministry_invitations invitation
      JOIN ministry_invitation_items item
        ON item.invitation_id = invitation.id
      JOIN ministries m ON m.id = item.ministry_id
      WHERE lower(invitation.email) = $1
        AND invitation.status = 'pending'
        AND invitation.expires_at > now()
        AND item.ministry_id = ANY($2::UUID[])
      ORDER BY m.name
    `,
    [email, invitationIds]
  )

  if (pendingResult.rowCount) {
    return jsonResponse(409, {
      message: `An active invitation already exists for ${pendingResult.rows
        .map((row) => row.name)
        .join(", ")}`,
    })
  }

  const token = createInvitationToken()
  const expiresAt = new Date(
    Date.now() + INVITATION_LIFETIME_DAYS * 24 * 60 * 60 * 1000
  )
  let invitationId

  await client.query("BEGIN")
  try {
    const invitationResult = await client.query(
      `
        INSERT INTO ministry_invitations (
          email, invited_user_id, token_hash, requested_by, expires_at
        )
        VALUES ($1, $2, $3, $4, $5)
        RETURNING id
      `,
      [
        email,
        existingUser?.id || null,
        hashInvitationToken(token),
        user.id,
        expiresAt,
      ]
    )
    invitationId = invitationResult.rows[0].id

    for (const ministry of invitationMinistries) {
      await client.query(
        `
          INSERT INTO ministry_invitation_items (invitation_id, ministry_id)
          VALUES ($1, $2)
        `,
        [invitationId, ministry.id]
      )
      await writeLevelAudit(client, {
        actor,
        user,
        action: "ministry_invitation.created",
        entityType: "ministry_invitation",
        entityId: invitationId,
        ministryId: ministry.id,
        beforeData: null,
        afterData: {
          invitedUserId: existingUser?.id || null,
          minorApproved: !accessReview && body.minorApproved === true,
          delivery: directLink ? "link" : "email",
          status: "pending",
          expiresAt,
        },
      })
    }
    await accessReview?.recordReview()
    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  }

  if (directLink) {
    return jsonResponse(201, {
      success: true,
      invitationUrl: buildInvitationUrl(event, token, "accept"),
      expiresAt,
      message: "Private invitation ready. No email was sent",
      skippedMinistries: selectedMinistries.filter(item => activeIds.has(item.id)).map(item => item.name),
    })
  }

  try {
    await sendMinistryInvitationEmail({
      email,
      ministries: invitationMinistries,
      acceptUrl: buildInvitationUrl(event, token, "accept", accessReview?.eventId),
      declineUrl: buildInvitationUrl(event, token, "decline"),
      expiresAt,
    })
  } catch (error) {
    await client.query(
      `
        UPDATE ministry_invitations
        SET status = 'revoked', responded_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'pending'
      `,
      [invitationId]
    )
    throw Object.assign(error, { invitationDeliveryFailed: true })
  }

  return jsonResponse(201, {
    success: true,
    message: `Invitation emailed for ${invitationMinistries.length} ${
      invitationMinistries.length === 1 ? "ministry" : "ministries"
    }`,
    skippedMinistries: selectedMinistries
      .filter((ministry) => activeIds.has(ministry.id))
      .map((ministry) => ministry.name),
  })
}

const manageInvitation = async (
  client,
  event,
  user,
  actor,
  managedMinistries,
  body
) => {
  const invitationId = body.invitationId?.toString()
  const action = body.action?.toString()
  if (!invitationId) {
    return jsonResponse(400, { message: "Invitation is required" })
  }

  await client.query("BEGIN")
  try {
    const invitationResult = await client.query(
      `
        SELECT id, email, requested_by, status, expires_at, created_at
        FROM ministry_invitations
        WHERE id = $1
        FOR UPDATE
      `,
      [invitationId]
    )
    const invitation = invitationResult.rows[0]
    if (!invitation) {
      await client.query("ROLLBACK")
      return jsonResponse(404, { message: "Invitation not found" })
    }
    if (invitation.status !== "pending") {
      await client.query("ROLLBACK")
      return jsonResponse(409, {
        message: "This invitation is no longer pending",
      })
    }
    if (!isGlobalManager(user) && invitation.requested_by !== user.id) {
      await client.query("ROLLBACK")
      return jsonResponse(403, {
        message: "Only a Super Admin or the invitation sender can manage it",
      })
    }

    const ministriesResult = await client.query(
      `
        SELECT ministry.id, ministry.name, ministry.slug
        FROM ministry_invitation_items item
        JOIN ministries ministry ON ministry.id = item.ministry_id
        WHERE item.invitation_id = $1
        ORDER BY ministry.name
      `,
      [invitationId]
    )
    const ministries = ministriesResult.rows
    if (
      !ministries.length ||
      ministries.some(
        (ministry) => !canManageMinistry(managedMinistries, ministry.id)
      )
    ) {
      await client.query("ROLLBACK")
      return jsonResponse(403, {
        message: "You cannot manage this invitation",
      })
    }

    if (action === "cancel_invitation") {
      await client.query(
        `
          UPDATE ministry_invitations
          SET status = 'revoked',
              token_hash = $2,
              responded_at = now(),
              updated_at = now()
          WHERE id = $1 AND status = 'pending'
        `,
        [invitationId, hashInvitationToken(createInvitationToken())]
      )
      await writeLevelAudit(client, {
        actor,
        user,
        action: "ministry_invitation.cancelled",
        entityType: "ministry_invitation",
        entityId: invitationId,
        ministryId: ministries[0].id,
        beforeData: {
          status: invitation.status,
          expiresAt: invitation.expires_at,
        },
        afterData: { status: "revoked" },
      })
      await client.query("COMMIT")
      return jsonResponse(200, {
        success: true,
        message: "Invitation cancelled. The previous link can no longer be used",
      })
    }

    const token = createInvitationToken()
    const expiresAt = new Date(
      Date.now() + INVITATION_LIFETIME_DAYS * 24 * 60 * 60 * 1000
    )
    await client.query(
      `
        UPDATE ministry_invitations
        SET token_hash = $2,
            requested_by = $4,
            expires_at = $3,
            updated_at = now()
        WHERE id = $1 AND status = 'pending'
      `,
      [invitationId, hashInvitationToken(token), expiresAt, user.id]
    )
    await sendMinistryInvitationEmail({
      email: invitation.email,
      ministries,
      acceptUrl: buildInvitationUrl(event, token, "accept"),
      declineUrl: buildInvitationUrl(event, token, "decline"),
      expiresAt,
    })
    await writeLevelAudit(client, {
      actor,
      user,
      action: "ministry_invitation.resent",
      entityType: "ministry_invitation",
      entityId: invitationId,
      ministryId: ministries[0].id,
      beforeData: {
        status: invitation.status,
        expiresAt: invitation.expires_at,
      },
      afterData: { status: "pending", expiresAt },
    })
    await client.query("COMMIT")
    return jsonResponse(200, {
      success: true,
      message: "Invitation resent",
    })
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  }
}

const updateMembership = async (
  client,
  event,
  user,
  actor,
  managedMinistries,
  body
) => {
  const ministryId = body.ministryId?.toString()
  const targetUserId = body.userId?.toString()
  const action = body.action?.toString()

  if (!action) {
    return jsonResponse(400, { message: "Membership action is incomplete" })
  }

  const reason = rejectionReason(body.reason)
  if (["decline_app_member", "decline_request", "decline_access_request"].includes(action) && !reason) {
    return jsonResponse(400, { message: "Enter a reason for rejection of up to 500 characters." })
  }

  if (["approve_app_member", "decline_app_member"].includes(action)) {
    if (!isGlobalManager(user)) {
      return jsonResponse(403, {
        message: "Only a Super Admin can review pending app members",
      })
    }
    if (!targetUserId) {
      return jsonResponse(400, { message: "Pending member is required" })
    }
    const requestedMinistryIds = Array.from(
      new Set(
        (Array.isArray(body.ministryIds) ? body.ministryIds : [])
          .map((id) => id?.toString())
          .filter(Boolean)
      )
    )
    if (
      requestedMinistryIds.some(
        (id) => !managedMinistries.some((ministry) => ministry.id === id)
      )
    ) {
      return jsonResponse(403, {
        message: "You cannot assign one or more selected ministries",
      })
    }

    await client.query("BEGIN")
    try {
      let notifyParent
      if (action === "decline_app_member") {
        const pendingResult = await client.query(
          `
            SELECT id, first_name, last_name, status
            FROM ministry_accounts
            WHERE id = $1 AND status = 'pending'
            FOR UPDATE
          `,
          [targetUserId]
        )
        if (!pendingResult.rowCount) {
          await client.query("ROLLBACK")
          return jsonResponse(404, { message: "Pending member not found" })
        }
        const { rows: [guardian] } = await client.query(
          `SELECT guardian.email FROM managed_profiles mp
           JOIN ministry_accounts guardian ON guardian.id = mp.guardian_user_id
           WHERE mp.child_user_id = $1 AND mp.status IN ('active','separation_pending')
           ORDER BY mp.created_at LIMIT 1`, [targetUserId])
        const child = pendingResult.rows[0]
        notifyParent = () => notifyRejection(guardian?.email, reason, child.first_name + " " + child.last_name)
        if (!(await hasParticipationHistory(client, targetUserId))) {
          const deleted = await permanentlyDeleteUnusedProfile(
            client,
            targetUserId
          )
          if (!deleted) {
            throw new Error("Unused pending profile could not be deleted")
          }
          await writeLevelAudit(client, {
            actor,
            user,
            action: "app_membership.declined_and_deleted",
            entityType: "user",
            entityId: targetUserId,
            ministryId: null,
            beforeData: pendingResult.rows[0],
            afterData: { deleted: true, reason },
          })
          await client.query("COMMIT")
          return jsonResponse(200, {
            success: true,
            message: "Pending profile declined and permanently removed. " + await notifyParent(),
          })
        }
      }
      const nextStatus =
        action === "approve_app_member" ? "active" : "inactive"
      const accountResult = await client.query(
        `
          UPDATE ministry_accounts
          SET status = $2, updated_at = now()
          WHERE id = $1 AND status = 'pending'
          RETURNING id, first_name, last_name, status
        `,
        [targetUserId, nextStatus]
      )
      if (!accountResult.rowCount) {
        await client.query("ROLLBACK")
        return jsonResponse(404, { message: "Pending member not found" })
      }

      if (nextStatus === "active") {
        for (const selectedMinistryId of requestedMinistryIds) {
          await client.query(
            `
              INSERT INTO ministry_members (
                ministry_id, user_id, level, status, can_serve, joined_at, updated_at
              ) VALUES ($1, $2, 'member', 'active', true, now(), now())
              ON CONFLICT (ministry_id, user_id)
              DO UPDATE SET status = 'active', can_serve = true, updated_at = now()
            `,
            [selectedMinistryId, targetUserId]
          )
          await addAutomaticGroupsForMembership(
            client,
            selectedMinistryId,
            targetUserId,
            actor.id
          )
          await restoreMinistryLeaveAssignments(
            client,
            targetUserId,
            selectedMinistryId
          )
        }
      }

      await writeLevelAudit(client, {
        actor,
        user,
        action:
          nextStatus === "active"
            ? "app_membership.approved"
            : "app_membership.declined",
        entityType: "user",
        entityId: targetUserId,
        ministryId: requestedMinistryIds[0] || null,
        beforeData: { status: "pending" },
        afterData: {
          status: nextStatus,
          ...(notifyParent ? { reason } : {}),
          ministryIds: requestedMinistryIds,
        },
      })
      await client.query("COMMIT")
      return jsonResponse(200, {
        success: true,
        message:
          nextStatus === "active"
            ? "Member accepted into the app"
            : "Member declined. " + await notifyParent(),
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (["resend_invitation", "cancel_invitation"].includes(action)) {
    return manageInvitation(
      client,
      event,
      user,
      actor,
      managedMinistries,
      body
    )
  }

  if (action === "activate_channel") {
    if (!isGlobalManager(user) || actor.id !== user.id) {
      return jsonResponse(403, { message: "Only a Super Admin can activate member channels" })
    }
    const channel = body.channel
    if (!targetUserId || !["email", "sms", "telegram", "push"].includes(channel)) {
      return jsonResponse(400, { message: "Select a member and notification method" })
    }
    const column = `notification_${channel}_enabled`
    await client.query("BEGIN")
    try {
      const { rows: [account] } = await client.query(
        `SELECT account.${column} AS enabled, ${connectionColumns}
         FROM ministry_accounts account WHERE account.id = $1 AND ${independentAccount}
         FOR UPDATE OF account`, [targetUserId]
      )
      if (!account || !connected(account, channel)) {
        await client.query("ROLLBACK")
        return jsonResponse(409, { message: "The member must finish connecting this method first." })
      }
      if (!account.enabled) {
        await client.query(`UPDATE ministry_accounts SET ${column} = true, updated_at = now() WHERE id = $1`, [targetUserId])
        await writeLevelAudit(client, {
          actor, user, action: "member.channel_activated", entityType: "user",
          entityId: targetUserId, ministryId: null,
          beforeData: { channel, enabled: false }, afterData: { channel, enabled: true },
        })
        await queueKlaviyoProfileSync(client, targetUserId)
      }
      await client.query("COMMIT")
      return jsonResponse(200, { success: true, message: "Notification method activated" })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (action === "set_background_check_verified") {
    const securityMinistry = managedMinistries.find(
      (ministry) => ministry.slug === "security"
    )
    if (!isGlobalManager(user) && !securityMinistry) {
      return jsonResponse(403, {
        message:
          "Only Security Ministry Admins or Super Admins can change verification",
      })
    }
    if (!targetUserId) {
      return jsonResponse(400, { message: "Member is required" })
    }
    const verified = body.verified === true
    await client.query("BEGIN")
    try {
      const existingResult = await client.query(
        `
          SELECT id, background_check_verified,
            background_check_verified_at, background_check_verified_by
          FROM ministry_accounts
          WHERE id = $1 AND status = 'active'
          FOR UPDATE
        `,
        [targetUserId]
      )
      const existing = existingResult.rows[0]
      if (!existing) {
        await client.query("ROLLBACK")
        return jsonResponse(404, { message: "Active Ministry member not found" })
      }
      const updatedResult = await client.query(
        `
          UPDATE ministry_accounts
          SET background_check_verified = $2,
              background_check_verified_at = CASE WHEN $2 THEN now() ELSE NULL END,
              background_check_verified_by = CASE WHEN $2 THEN $3 ELSE NULL END,
              updated_at = now()
          WHERE id = $1
          RETURNING id, background_check_verified,
            background_check_verified_at, background_check_verified_by
        `,
        [targetUserId, verified, actor.id]
      )
      await writeLevelAudit(client, {
        actor,
        user,
        action: verified
          ? "member.background_check_verified"
          : "member.background_check_verification_removed",
        entityType: "user_background_check",
        entityId: targetUserId,
        ministryId: securityMinistry?.id || null,
        beforeData: existing,
        afterData: updatedResult.rows[0],
      })
      await client.query("COMMIT")
      return jsonResponse(200, {
        success: true,
        message: verified
          ? "Background check marked verified"
          : "Background check verification removed",
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (action === "set_global_role") {
    if (!isGlobalManager(user)) {
      return jsonResponse(403, {
        message: "Only a global administrator can change global access",
      })
    }
    if (!targetUserId) {
      return jsonResponse(400, { message: "Member is required" })
    }
    if (targetUserId === user.id) {
      return jsonResponse(409, {
        message: "You cannot change your own global access",
      })
    }
    const globalRole =
      body.globalRole === "super_admin" ? "super_admin" : "regular"

    await client.query("BEGIN")
    try {
      const existingResult = await client.query(
        `
          SELECT target.id, target.global_role, target.status
          FROM ministry_accounts target
          WHERE target.id = $1
            AND target.status = 'active'
            AND target.global_role <> 'owner'
            AND EXISTS (
              SELECT 1
              FROM ministry_members membership
              WHERE membership.user_id = target.id
                AND membership.status = 'active'
            )
          FOR UPDATE
        `,
        [targetUserId]
      )
      const existing = existingResult.rows[0]
      if (!existing) {
        await client.query("ROLLBACK")
        return jsonResponse(404, { message: "Ministry member not found" })
      }
      const result = await client.query(
        `
          UPDATE ministry_accounts
          SET global_role = $1, updated_at = now()
          WHERE id = $2
          RETURNING id, global_role, status
        `,
        [globalRole, targetUserId]
      )
      await writeLevelAudit(client, {
        actor,
        user,
        action: "ministry_user.global_role_changed",
        entityType: "user",
        entityId: targetUserId,
        ministryId: null,
        beforeData: existing,
        afterData: result.rows[0],
      })
      await client.query("COMMIT")
      return jsonResponse(200, {
        success: true,
        message:
          globalRole === "super_admin"
            ? "Super Admin access granted"
            : "Super Admin access removed",
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (action === "suppress_profile") {
    if (!isGlobalManager(user)) {
      return jsonResponse(403, {
        message: "Only a global administrator can suppress a member profile",
      })
    }
    if (!targetUserId) {
      return jsonResponse(400, { message: "Member is required" })
    }
    if (targetUserId === user.id) {
      return jsonResponse(409, {
        message: "You cannot suppress your own profile",
      })
    }

    await client.query("BEGIN")
    try {
      const targetResult = await client.query(
        `
          SELECT id, first_name, last_name, email, global_role, status
          FROM ministry_accounts
          WHERE id = $1
            AND status = 'active'
            AND global_role <> 'owner'
          FOR UPDATE
        `,
        [targetUserId]
      )
      const target = targetResult.rows[0]
      if (!target) {
        await client.query("ROLLBACK")
        return jsonResponse(404, { message: "Active Ministry member not found" })
      }

      const activeSuppression = await client.query(
        `
          SELECT id
          FROM ministry_profile_suppressions
          WHERE user_id = $1
            AND reactivated_at IS NULL
          FOR UPDATE
        `,
        [targetUserId]
      )
      if (activeSuppression.rowCount) {
        await client.query("ROLLBACK")
        return jsonResponse(409, { message: "This profile is already suppressed" })
      }

      const membershipsResult = await client.query(
        `
          SELECT id, ministry_id, level, status, can_serve, highest_level_id
          FROM ministry_members
          WHERE user_id = $1
            AND status = 'active'
          FOR UPDATE
        `,
        [targetUserId]
      )
      if (!(await hasParticipationHistory(client, targetUserId))) {
        const deleted = await permanentlyDeleteUnusedProfile(
          client,
          targetUserId
        )
        if (!deleted) {
          throw new Error("Unused profile could not be deleted")
        }
        await writeLevelAudit(client, {
          actor,
          user,
          action: "ministry_profile.deleted_unused",
          entityType: "user",
          entityId: targetUserId,
          ministryId: null,
          beforeData: { ...target, memberships: [] },
          afterData: { deleted: true },
        })
        await client.query("COMMIT")
        const name = [target.first_name, target.last_name]
          .filter(Boolean)
          .join(" ")
        return jsonResponse(200, {
          success: true,
          message: `${name || target.email || "Unused profile"} had no ministry or assignment history and was permanently removed`,
        })
      }
      const suppressionResult = await client.query(
        `
          INSERT INTO ministry_profile_suppressions (
            user_id, suppressed_by, reason
          )
          VALUES ($1, $2, $3)
          RETURNING id, user_id, suppressed_by, suppressed_at
        `,
        [targetUserId, actor.id, cleanText(body.reason, 500) || null]
      )

      await client.query(
        `
          UPDATE ministry_members
          SET status = 'inactive', updated_at = now()
          WHERE user_id = $1
            AND status = 'active'
        `,
        [targetUserId]
      )
      await client.query(
        `
          UPDATE ministry_accounts
          SET global_role = 'regular', updated_at = now()
          WHERE id = $1
            AND global_role <> 'owner'
        `,
        [targetUserId]
      )
      await client.query(
        `
          UPDATE ministry_login_links
          SET revoked_at = now()
          WHERE user_id = $1
            AND consumed_at IS NULL
            AND revoked_at IS NULL
        `,
        [targetUserId]
      )

      await writeLevelAudit(client, {
        actor,
        user,
        action: "ministry_profile.suppressed",
        entityType: "user",
        entityId: targetUserId,
        ministryId: null,
        beforeData: {
          ...target,
          memberships: membershipsResult.rows,
        },
        afterData: {
          status: "suppressed",
          suppressionId: suppressionResult.rows[0].id,
          activeMemberships: 0,
          globalRole: "regular",
        },
      })
      await client.query("COMMIT")

      const name = [target.first_name, target.last_name]
        .filter(Boolean)
        .join(" ")
      return jsonResponse(200, {
        success: true,
        message: `${name || target.email || "Member"} was suppressed and removed from active member lists`,
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (!ministryId && action !== "decline_access_request") {
    return jsonResponse(400, { message: "Ministry is required" })
  }

  if (
    [
      "create_ministry_level",
      "update_ministry_level",
      "move_ministry_level",
      "reorder_ministry_levels",
      "archive_ministry_level",
    ].includes(action)
  ) {
    if (!canManageMinistry(managedMinistries, ministryId)) {
      return jsonResponse(403, { message: "You cannot manage this ministry" })
    }

    await client.query("BEGIN")
    try {
      if (action === "create_ministry_level") {
        const name = cleanText(body.name, 100)
        const description = cleanText(body.description, 1000) || null
        const iconKey = cleanIconKey(body.iconKey)
        if (!name) {
          await client.query("ROLLBACK")
          return jsonResponse(400, { message: "Level name is required" })
        }
        const result = await client.query(
          `
            INSERT INTO ministry_levels (
              ministry_id,
              name,
              description,
              icon_key,
              rank_order,
              created_by,
              updated_by
            )
            VALUES (
              $1,
              $2,
              $3,
              $4,
              (
                SELECT COALESCE(max(rank_order), 0) + 1
                FROM ministry_levels
                WHERE ministry_id = $1
                  AND status = 'active'
              ),
              $5,
              $5
            )
            RETURNING id, name, description, icon_key, rank_order, status
          `,
          [ministryId, name, description, iconKey, actor.id]
        )
        const created = result.rows[0]
        await writeLevelAudit(client, {
          actor,
          user,
          action: "ministry_level.created",
          entityType: "ministry_level",
          entityId: created.id,
          ministryId,
          afterData: created,
        })
        await client.query("COMMIT")
        return jsonResponse(201, {
          success: true,
          message: `${created.name} added as the highest ministry level`,
        })
      }

      if (action === "reorder_ministry_levels") {
        const orderedLevelIds = Array.isArray(body.orderedLevelIds)
          ? body.orderedLevelIds.map((id) => cleanText(id, 100)).filter(Boolean)
          : []
        const levelsResult = await client.query(
          `
            SELECT id, name, description, icon_key, rank_order, status
            FROM ministry_levels
            WHERE ministry_id = $1
              AND status = 'active'
            ORDER BY rank_order
            FOR UPDATE
          `,
          [ministryId]
        )
        const currentIds = levelsResult.rows.map((level) => level.id)
        const requestedIds = new Set(orderedLevelIds)
        if (
          orderedLevelIds.length !== currentIds.length ||
          requestedIds.size !== currentIds.length ||
          currentIds.some((id) => !requestedIds.has(id))
        ) {
          await client.query("ROLLBACK")
          return jsonResponse(409, {
            message: "The ministry levels changed. Please reload and try again.",
          })
        }
        const byId = new Map(
          levelsResult.rows.map((level) => [level.id, level])
        )
        const levels = orderedLevelIds.map((id) => byId.get(id))
        const offset =
          Math.max(...levels.map((level) => Number(level.rank_order)), 0) +
          levels.length +
          100
        await client.query(
          `
            UPDATE ministry_levels
            SET rank_order = rank_order + $2,
                updated_by = $3,
                updated_at = now()
            WHERE ministry_id = $1
              AND status = 'active'
          `,
          [ministryId, offset, actor.id]
        )
        for (const [index, level] of levels.entries()) {
          await client.query(
            `
              UPDATE ministry_levels
              SET rank_order = $2,
                  updated_by = $3,
                  updated_at = now()
              WHERE id = $1
            `,
            [level.id, index + 1, actor.id]
          )
        }
        await writeLevelAudit(client, {
          actor,
          user,
          action: "ministry_level.reordered",
          entityType: "ministry_level",
          entityId: ministryId,
          ministryId,
          beforeData: levelsResult.rows,
          afterData: levels.map((level, index) => ({
            id: level.id,
            rank_order: index + 1,
          })),
        })
        await client.query("COMMIT")
        return jsonResponse(200, {
          success: true,
          message: "Ministry level order updated",
        })
      }

      const levelId = cleanText(body.levelId, 100)
      if (!levelId) {
        await client.query("ROLLBACK")
        return jsonResponse(400, { message: "Ministry level is required" })
      }
      const levelResult = await client.query(
        `
          SELECT id, name, description, icon_key, rank_order, status
          FROM ministry_levels
          WHERE id = $1
            AND ministry_id = $2
            AND status = 'active'
          FOR UPDATE
        `,
        [levelId, ministryId]
      )
      const existingLevel = levelResult.rows[0]
      if (!existingLevel) {
        await client.query("ROLLBACK")
        return jsonResponse(404, { message: "Ministry level not found" })
      }

      if (action === "update_ministry_level") {
        const name = cleanText(body.name, 100)
        const description = cleanText(body.description, 1000) || null
        const iconKey = cleanIconKey(body.iconKey)
        if (!name) {
          await client.query("ROLLBACK")
          return jsonResponse(400, { message: "Level name is required" })
        }
        const result = await client.query(
          `
            UPDATE ministry_levels
            SET name = $2,
                description = $3,
                icon_key = $4,
                updated_by = $5,
                updated_at = now()
            WHERE id = $1
            RETURNING id, name, description, icon_key, rank_order, status
          `,
          [levelId, name, description, iconKey, actor.id]
        )
        const updated = result.rows[0]
        await writeLevelAudit(client, {
          actor,
          user,
          action: "ministry_level.updated",
          entityType: "ministry_level",
          entityId: levelId,
          ministryId,
          beforeData: existingLevel,
          afterData: updated,
        })
        await client.query("COMMIT")
        return jsonResponse(200, {
          success: true,
          message: "Ministry level updated",
        })
      }

      if (action === "move_ministry_level") {
        const direction = body.direction === "up" ? "up" : "down"
        const levelsResult = await client.query(
          `
            SELECT id, name, description, icon_key, rank_order, status
            FROM ministry_levels
            WHERE ministry_id = $1
              AND status = 'active'
            ORDER BY rank_order
            FOR UPDATE
          `,
          [ministryId]
        )
        const levels = levelsResult.rows.map((level) => ({ ...level }))
        const currentIndex = levels.findIndex((level) => level.id === levelId)
        const nextIndex =
          direction === "up" ? currentIndex + 1 : currentIndex - 1
        if (currentIndex < 0 || nextIndex < 0 || nextIndex >= levels.length) {
          await client.query("ROLLBACK")
          return jsonResponse(409, {
            message:
              direction === "up"
                ? "This is already the highest level"
                : "This is already the lowest level",
          })
        }
        ;[levels[currentIndex], levels[nextIndex]] = [
          levels[nextIndex],
          levels[currentIndex],
        ]
        const offset =
          Math.max(...levels.map((level) => Number(level.rank_order)), 0) +
          levels.length +
          100
        await client.query(
          `
            UPDATE ministry_levels
            SET rank_order = rank_order + $2,
                updated_by = $3,
                updated_at = now()
            WHERE ministry_id = $1
              AND status = 'active'
          `,
          [ministryId, offset, actor.id]
        )
        for (const [index, level] of levels.entries()) {
          await client.query(
            `
              UPDATE ministry_levels
              SET rank_order = $2,
                  updated_by = $3,
                  updated_at = now()
              WHERE id = $1
            `,
            [level.id, index + 1, actor.id]
          )
        }
        await writeLevelAudit(client, {
          actor,
          user,
          action: "ministry_level.reordered",
          entityType: "ministry_level",
          entityId: levelId,
          ministryId,
          beforeData: levelsResult.rows,
          afterData: levels.map((level, index) => ({
            id: level.id,
            rank_order: index + 1,
          })),
        })
        await client.query("COMMIT")
        return jsonResponse(200, {
          success: true,
          message: "Ministry level order updated",
        })
      }

      const usageResult = await client.query(
        `
          SELECT
            EXISTS (
              SELECT 1
              FROM ministry_members
              WHERE highest_level_id = $1
            ) AS has_members,
            EXISTS (
              SELECT 1
              FROM template_responsibilities
              WHERE required_ministry_level_id = $1
                AND status = 'active'
            ) AS has_templates,
            EXISTS (
              SELECT 1
              FROM event_responsibilities
              WHERE required_ministry_level_id = $1
                AND status <> 'cancelled'
            ) AS has_events
        `,
        [levelId]
      )
      const usage = usageResult.rows[0]
      if (usage.has_members || usage.has_templates || usage.has_events) {
        await client.query("ROLLBACK")
        return jsonResponse(409, {
          message:
            "This level is in use by members or responsibilities and cannot be archived",
        })
      }
      await client.query(
        `
          UPDATE ministry_levels
          SET status = 'archived',
              updated_by = $2,
              updated_at = now()
          WHERE id = $1
        `,
        [levelId, actor.id]
      )
      await writeLevelAudit(client, {
        actor,
        user,
        action: "ministry_level.archived",
        entityType: "ministry_level",
        entityId: levelId,
        ministryId,
        beforeData: existingLevel,
        afterData: { ...existingLevel, status: "archived" },
      })
      await client.query("COMMIT")
      return jsonResponse(200, {
        success: true,
        message: "Ministry level archived",
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (action === "update_access_link") {
    if (!canManageMinistry(managedMinistries, ministryId)) {
      return jsonResponse(403, { message: "You cannot manage this ministry" })
    }
    const code = normalizeAccessCode(body.code)
    const previousCode = normalizeAccessCode(body.previousCode)
    if (!isAccessCode(code)) {
      return jsonResponse(400, { message: "Use 1–90 letters, numbers, or hyphens, starting with a letter or number." })
    }
    if (code === previousCode) return jsonResponse(200, { message: "Invite link is already current" })
    await client.query("BEGIN")
    try {
      const retired = await client.query(
        `UPDATE ministry_access_links SET retired_at = now()
         WHERE ministry_id = $1 AND code = $2 AND retired_at IS NULL RETURNING code`,
        [ministryId, previousCode]
      )
      if (!retired.rowCount) {
        await client.query("ROLLBACK")
        return jsonResponse(409, { message: "The invite link changed. Reload Members and try again." })
      }
      const newLink = await client.query(
        `INSERT INTO ministry_access_links (code, ministry_id)
         VALUES ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING code`,
        [code, ministryId]
      )
      if (!newLink.rowCount) {
        await client.query("ROLLBACK")
        return jsonResponse(409, { message: "That invite link is already in use or was used before. Choose a different ending." })
      }
      await writeLevelAudit(client, {
        actor, user, action: "ministry.access_link_updated", entityType: "ministry",
        entityId: ministryId, ministryId, beforeData: { code: previousCode }, afterData: { code },
      })
      await client.query("COMMIT")
      return jsonResponse(200, { message: "Invite link updated. The previous link has expired." })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (["approve_access_request", "decline_access_request", "transfer_access_request"].includes(action)) {
    const requestId = body.requestId?.toString()
    if (!requestId) {
      return jsonResponse(400, { message: "Access request is required" })
    }
    const accessRequest = (await listPendingAccessRequests(client, user))
      .find((request) => request.id === requestId)
    if (!accessRequest) {
      return jsonResponse(404, { message: "Access request not found" })
    }

    const stale = "This request changed. Refresh the list before reviewing it."
    if (body.revision !== accessRequest.revision) return jsonResponse(409, { message: stale })
    if (action === "transfer_access_request") {
      const destination = (await transferDestinations(client)).find(item => item.id === ministryId)
      if (!destination || ministryId === accessRequest.source_ministry_id) {
        return jsonResponse(400, { message: "Choose a different active ministry." })
      }
      await client.query("BEGIN")
      try {
        // Detach the event so its other reviewers no longer have access.
        const changed = await client.query(
          `UPDATE ministry_access_requests
           SET source_ministry_id = $2, source_event_id = NULL, updated_at = now()
           WHERE id = $1 AND status = 'pending' AND updated_at::TEXT = $3
             AND EXISTS (SELECT 1 FROM ministries WHERE id = $2 AND status = 'active')
           RETURNING id`,
          [requestId, ministryId, accessRequest.revision]
        )
        if (!changed.rowCount) {
          await client.query("ROLLBACK")
          return jsonResponse(409, { message: stale })
        }
        await writeLevelAudit(client, {
          actor, user, action: "ministry_access_request.transferred",
          entityType: "ministry_access_request", entityId: requestId, ministryId,
          beforeData: { ministryId: accessRequest.source_ministry_id, eventId: accessRequest.event_id },
          afterData: { ministryId, status: "pending" },
        })
        await client.query("COMMIT")
      } catch (error) {
        await client.query("ROLLBACK")
        if (error.code === "23505") return jsonResponse(409, { message: "This person already has a pending request there." })
        throw error
      }
      return jsonResponse(200, { success: true, message: "Transferred to " + destination.name + " for review." })
    }

    const eventMinistries = accessRequest.event_ministry_ids || []
    const approvalMinistryId = action === "approve_access_request"
      ? accessRequest.source_ministry_id || ministryId || accessRequest.ministry_id
      : null
    const invitationMinistries = managedMinistries
    if (eventMinistries.length) {
      if (approvalMinistryId && !eventMinistries.includes(approvalMinistryId)) {
        return jsonResponse(403, { message: "Choose a ministry associated with this event" })
      }
    }
    if (action === "approve_access_request" &&
        !canManageMinistry(invitationMinistries, approvalMinistryId)) {
      return jsonResponse(403, { message: "Choose a ministry you can approve this request for" })
    }

    const nextStatus =
      action === "approve_access_request" ? "approved" : "declined"
    const recordReview = async () => {
      const updateResult = await client.query(
        `
          UPDATE ministry_access_requests
          SET status = $2,
              reviewed_by = $3,
              assigned_ministry_id = CASE WHEN $2 = 'approved' THEN $4::UUID ELSE NULL END,
              reviewed_at = now(),
              updated_at = now()
          WHERE id = $1 AND status = 'pending' AND updated_at::TEXT = $5
          RETURNING id
        `,
        [requestId, nextStatus, actor.id, approvalMinistryId || null, accessRequest.revision]
      )
      if (!updateResult.rowCount) {
        throw Object.assign(new Error("This access request was already reviewed"), { status: 409 })
      }
      await writeLevelAudit(client, {
        actor,
        user,
        action: `ministry_access_request.${nextStatus}`,
        entityType: "ministry_access_request",
        entityId: requestId,
        ministryId: approvalMinistryId,
        beforeData: {
          status: "pending",
          createdAt: accessRequest.created_at,
        },
        afterData: {
          status: nextStatus,
          ...(nextStatus === "declined" ? { reason } : {}),
          assignedMinistryId: nextStatus === "approved" ? approvalMinistryId : null,
          ...(accessRequest.existing_user_id ? { existingUserId: accessRequest.existing_user_id } : {}),
        },
      })
    }
    if (nextStatus === "approved" && !accessRequest.existing_user_id) {
      const invitation = await createInvitation(client, event, user, actor, invitationMinistries, {
        email: accessRequest.email, ministryIds: [approvalMinistryId],
      }, { recordReview, eventId: accessRequest.event_id }).catch(async (error) => {
        if (error.invitationDeliveryFailed) {
          await client.query(`
            UPDATE ministry_access_requests SET status = 'pending', reviewed_by = NULL,
              assigned_ministry_id = NULL, reviewed_at = NULL, updated_at = now()
            WHERE id = $1 AND status = 'approved' AND reviewed_by = $2
          `, [requestId, actor.id])
        }
        throw error
      })
      if (invitation.statusCode >= 300) return invitation
      return jsonResponse(200, { success: true, message: "Access request approved and invitation emailed" })
    }

    const approved = nextStatus === "approved"
    await client.query("BEGIN")
    try {
      await recordReview()
      if (approved) {
        const account = await client.query(
          `SELECT account.id FROM ministry_accounts account
           WHERE account.id = $1 AND lower(btrim(account.email)) = $2
             AND ${existingRequesterEligibility}
           FOR UPDATE`,
          [accessRequest.existing_user_id, normalizeEmail(accessRequest.email)]
        )
        if (!account.rowCount) {
          throw Object.assign(new Error("The requester’s account changed. Reload the request and try again."), { status: 409 })
        }
        const membership = await client.query(
          `INSERT INTO ministry_members AS membership (
             ministry_id, user_id, level, status, can_serve, joined_at, updated_at
           ) VALUES ($1, $2, 'member', 'active', true, now(), now())
           ON CONFLICT (ministry_id, user_id) DO UPDATE SET
             level = 'member', status = 'active', can_serve = true,
             joined_at = now(), updated_at = now()
           WHERE membership.status <> 'active'
           RETURNING id`,
          [approvalMinistryId, accessRequest.existing_user_id]
        )
        if (membership.rowCount) {
          await addAutomaticGroupsForMembership(client, approvalMinistryId, accessRequest.existing_user_id, actor.id)
          await restoreMinistryLeaveAssignments(client, accessRequest.existing_user_id, approvalMinistryId)
        }
      }
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    }

    const ministryName = approved
      ? invitationMinistries.find((ministry) => ministry.id === approvalMinistryId)?.name
      : accessRequest.requested_ministry_name
    const message = approved ? "Access request approved and membership activated" : "Access request declined"
    try {
      await sendMinistryAccessDecisionEmail({ email: accessRequest.email, ministryName, approved, reason })
      return jsonResponse(200, { success: true, message: `${message}. Decision emailed.` })
    } catch (error) {
      console.error("Unable to email the Ministry access decision:", error?.code || error?.name)
      return jsonResponse(200, { success: true, message: `${message}. The decision email could not be sent.` })
    }
  }

  if (["create_group", "update_group", "archive_group", "reorder_groups"].includes(action)) {
    if (!canManageMinistry(managedMinistries, ministryId)) {
      return jsonResponse(403, { message: "You cannot manage this ministry" })
    }
    const groupId = cleanText(body.groupId, 100)
    await client.query("BEGIN")
    try {
      if (action === "create_group") {
        const name = cleanText(body.name, 120)
        if (!name) {
          await client.query("ROLLBACK")
          return jsonResponse(400, { message: "Group name is required" })
        }
        const result = await client.query(
          `
            INSERT INTO ministry_groups (
              ministry_id, name, description, sort_order,
              automatic_membership, created_by, updated_by
            )
            VALUES (
              $1, $2, $3,
              COALESCE((SELECT max(sort_order) + 1 FROM ministry_groups WHERE ministry_id = $1), 1),
              $4, $5, $5
            )
            RETURNING id, name, description, sort_order, automatic_membership, status
          `,
          [ministryId, name, cleanText(body.description, 1000) || null, body.automaticMembership === true, actor.id]
        )
        const group = result.rows[0]
        if (group.automatic_membership) {
          await client.query(
            `
              INSERT INTO ministry_group_members (group_id, ministry_member_id, added_by)
              SELECT $1, id, $2 FROM ministry_members
              WHERE ministry_id = $3 AND status = 'active'
              ON CONFLICT (group_id, ministry_member_id) DO NOTHING
            `,
            [group.id, actor.id, ministryId]
          )
        }
        await writeLevelAudit(client, {
          actor, user, action: "ministry_group.created", entityType: "ministry_group",
          entityId: group.id, ministryId, beforeData: null, afterData: group,
        })
      } else if (action === "reorder_groups") {
        const groupIds = Array.isArray(body.groupIds) ? [...new Set(body.groupIds.map(String))] : []
        const valid = await client.query(
          `SELECT id FROM ministry_groups WHERE ministry_id = $1 AND status = 'active'`,
          [ministryId]
        )
        if (groupIds.length !== valid.rowCount || valid.rows.some((row) => !groupIds.includes(row.id))) {
          await client.query("ROLLBACK")
          return jsonResponse(400, { message: "Include every active group once" })
        }
        for (let index = 0; index < groupIds.length; index += 1) {
          await client.query(
            `UPDATE ministry_groups SET sort_order = $2, updated_by = $3, updated_at = now() WHERE id = $1`,
            [groupIds[index], index + 1, actor.id]
          )
        }
      } else {
        const existingResult = await client.query(
          `SELECT * FROM ministry_groups WHERE id = $1 AND ministry_id = $2 AND status = 'active' FOR UPDATE`,
          [groupId, ministryId]
        )
        const existing = existingResult.rows[0]
        if (!existing) {
          await client.query("ROLLBACK")
          return jsonResponse(404, { message: "Group not found" })
        }
        if (action === "archive_group") {
          if (existing.automatic_membership) {
            await client.query("ROLLBACK")
            return jsonResponse(409, { message: "Disable automatic membership before archiving this group" })
          }
          await client.query(
            `UPDATE ministry_groups SET status = 'archived', updated_by = $2, updated_at = now() WHERE id = $1`,
            [groupId, actor.id]
          )
        } else {
          const name = cleanText(body.name, 120)
          if (!name) {
            await client.query("ROLLBACK")
            return jsonResponse(400, { message: "Group name is required" })
          }
          const automaticMembership = body.automaticMembership === true
          await client.query(
            `UPDATE ministry_groups SET name = $2, description = $3, automatic_membership = $4, updated_by = $5, updated_at = now() WHERE id = $1`,
            [groupId, name, cleanText(body.description, 1000) || null, automaticMembership, actor.id]
          )
          if (automaticMembership && !existing.automatic_membership) {
            await client.query(
              `
                INSERT INTO ministry_group_members (group_id, ministry_member_id, added_by)
                SELECT $1, id, $2 FROM ministry_members
                WHERE ministry_id = $3 AND status = 'active'
                ON CONFLICT (group_id, ministry_member_id) DO NOTHING
              `,
              [groupId, actor.id, ministryId]
            )
          }
        }
        await writeLevelAudit(client, {
          actor, user,
          action: action === "archive_group" ? "ministry_group.archived" : "ministry_group.updated",
          entityType: "ministry_group", entityId: groupId, ministryId,
          beforeData: existing, afterData: action === "archive_group" ? { ...existing, status: "archived" } : { name: cleanText(body.name, 120), description: cleanText(body.description, 1000), automaticMembership: body.automaticMembership === true },
        })
      }
      await client.query("COMMIT")
      return jsonResponse(200, { success: true, message: "Groups updated" })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      if (error?.code === "23505") return jsonResponse(409, { message: "A group with that name already exists" })
      throw error
    }
  }

  if (["approve_request", "decline_request"].includes(action)) {
    if (!canManageMinistry(managedMinistries, ministryId)) {
      return jsonResponse(403, { message: "You cannot manage this ministry" })
    }
    const requestId = body.requestId?.toString()
    if (!requestId)
      return jsonResponse(400, { message: "Membership request is required" })
    await client.query("BEGIN")
    try {
      const requestResult = await client.query(
        `
          SELECT request.id, request.child_user_id, guardian.email,
            concat_ws(' ', child.first_name, child.last_name) AS child_name
          FROM managed_profile_membership_requests request
          JOIN ministry_accounts guardian ON guardian.id = request.guardian_user_id
          JOIN ministry_accounts child ON child.id = request.child_user_id
          WHERE request.id = $1 AND request.ministry_id = $2 AND request.status = 'pending'
          FOR UPDATE OF request
        `,
        [requestId, ministryId]
      )
      if (!requestResult.rowCount) {
        await client.query("ROLLBACK")
        return jsonResponse(404, { message: "Membership request not found" })
      }
      const request = requestResult.rows[0]
      if (action === "approve_request") {
        await client.query(
          `
            INSERT INTO ministry_members (
              ministry_id, user_id, level, status, can_serve, joined_at, updated_at
            ) VALUES ($1, $2, 'member', 'active', true, now(), now())
            ON CONFLICT (ministry_id, user_id)
            DO UPDATE SET level = 'member', status = 'active', can_serve = true, updated_at = now()
          `,
          [ministryId, request.child_user_id]
        )
        await addAutomaticGroupsForMembership(
          client,
          ministryId,
          request.child_user_id,
          actor.id
        )
        await restoreMinistryLeaveAssignments(
          client,
          request.child_user_id,
          ministryId
        )
      }
      await client.query(
        `
          UPDATE managed_profile_membership_requests
          SET status = $1, reviewed_by = $2, reviewed_at = now(), updated_at = now()
          WHERE id = $3
        `,
        [
          action === "approve_request" ? "approved" : "declined",
          actor.id,
          requestId,
        ]
      )
      await client.query(
        `
          INSERT INTO managed_profile_audit (
            actor_user_id, subject_user_id, action, entity_type, entity_id, metadata
          ) VALUES ($1, $2, $3, 'ministry', $4, $5::JSONB)
        `,
        [
          actor.id,
          request.child_user_id,
          action === "approve_request"
            ? "membership.approved"
            : "membership.declined",
          ministryId,
          JSON.stringify(action === "decline_request" ? { reason } : {}),
        ]
      )
      await client.query("COMMIT")
      return jsonResponse(200, {
        success: true,
        message:
          action === "approve_request"
            ? "Child membership approved"
            : "Membership request declined. " + await notifyRejection(request.email, reason, request.child_name,
              managedMinistries.find(item => item.id === ministryId)?.name),
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (action === "add_existing_members" || action === "add_existing_member") {
    if (!canManageMinistry(managedMinistries, ministryId)) {
      return jsonResponse(403, { message: "You cannot manage this ministry" })
    }
    const submittedIds = action === "add_existing_member" ? [targetUserId] : body.userIds
    if (!Array.isArray(submittedIds) || !submittedIds.length ||
        submittedIds.some((id) => typeof id !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id))) {
      return jsonResponse(400, { message: "Select at least one valid app member" })
    }
    const userIds = [...new Set(submittedIds.map((id) => id.toLowerCase()))]

    await client.query("BEGIN")
    try {
      const added = await client.query(
        `INSERT INTO ministry_members AS membership (
           ministry_id, user_id, level, status, can_serve, joined_at, updated_at
         )
         SELECT $1, account.id, 'member', 'active', true, now(), now()
         FROM ministry_accounts account
         WHERE account.id = ANY($2::UUID[]) AND ${existingMemberEligibility("account")}
         ORDER BY account.id
         ON CONFLICT (ministry_id, user_id) DO UPDATE SET
           level = 'member', status = 'active', can_serve = true,
           joined_at = now(), updated_at = now()
         WHERE membership.status <> 'active'
         RETURNING id, user_id`,
        [ministryId, userIds]
      )
      for (const { id, user_id: userId } of added.rows) {
        await addAutomaticGroupsForMembership(client, ministryId, userId, actor.id)
        await writeLevelAudit(client, {
          actor, user,
          action: "ministry_membership.added",
          entityType: "ministry_member",
          entityId: id,
          ministryId,
          afterData: { userId, level: "member", status: "active" },
        })
      }
      await client.query("COMMIT")
      const addedCount = added.rowCount || 0
      return jsonResponse(200, {
        success: true,
        addedCount,
        skippedCount: userIds.length - addedCount,
        message: addedCount
          ? `Added ${addedCount} ${addedCount === 1 ? "member" : "members"}.${addedCount < userIds.length ? " Other selections were already members or are no longer eligible." : ""}`
          : "No members were added. The selections were already members or are no longer eligible.",
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (!targetUserId) {
    return jsonResponse(400, { message: "Member is required" })
  }

  const isLeaving = action === "leave" && targetUserId === user.id
  const isUpdatingOwnPreferences =
    action === "set_serving_preferences" && targetUserId === user.id
  if (
    !isLeaving &&
    !isUpdatingOwnPreferences &&
    !canManageMinistry(managedMinistries, ministryId)
  ) {
    return jsonResponse(403, { message: "You cannot manage this ministry" })
  }

  if (action === "set_serving_preferences") {
    const allowedPreferences = new Set([
      "prefer",
      "sometimes",
      "if_necessary",
      "cannot_serve",
      "not_specified",
    ])
    const servingPreference = cleanText(body.servingPreference, 40)
    if (!allowedPreferences.has(servingPreference)) {
      return jsonResponse(400, { message: "Choose a serving preference" })
    }
    const parseOptionalLimit = (value) => {
      if (value == null || value === "") return null
      const parsed = Number(value)
      return Number.isInteger(parsed) && parsed >= 1 && parsed <= 100
        ? parsed
        : undefined
    }
    const monthlyFrequencyLimit = parseOptionalLimit(
      body.monthlyFrequencyLimit
    )
    const automaticAssignmentMonthlyLimit = parseOptionalLimit(
      body.automaticAssignmentMonthlyLimit
    )
    if (
      monthlyFrequencyLimit === undefined ||
      automaticAssignmentMonthlyLimit === undefined
    ) {
      return jsonResponse(400, {
        message: "Monthly limits must be blank or between 1 and 100",
      })
    }

    await client.query("BEGIN")
    try {
      const existingResult = await client.query(
        `
          SELECT id, serving_preference, monthly_frequency_limit
          FROM ministry_members
          WHERE ministry_id = $1
            AND user_id = $2
            AND status = 'active'
          LIMIT 1
          FOR UPDATE
        `,
        [ministryId, targetUserId]
      )
      const existing = existingResult.rows[0]
      if (!existing) {
        await client.query("ROLLBACK")
        return jsonResponse(404, { message: "Member not found" })
      }
      const updatedResult = await client.query(
        `
          UPDATE ministry_members
          SET serving_preference = $2,
              monthly_frequency_limit = $3,
              updated_at = now()
          WHERE id = $1
          RETURNING id, serving_preference, monthly_frequency_limit
        `,
        [existing.id, servingPreference, monthlyFrequencyLimit]
      )

      let accountLimitBefore = null
      let accountLimitAfter = null
      if (targetUserId === user.id || isGlobalManager(user)) {
        const previousAccountResult = await client.query(
          `
            SELECT automatic_assignment_monthly_limit
            FROM ministry_accounts
            WHERE id = $1
            FOR UPDATE
          `,
          [targetUserId]
        )
        accountLimitBefore =
          previousAccountResult.rows[0]?.automatic_assignment_monthly_limit ??
          null
        const accountResult = await client.query(
          `
            UPDATE ministry_accounts
            SET automatic_assignment_monthly_limit = $2,
                updated_at = now()
            WHERE id = $1
            RETURNING automatic_assignment_monthly_limit
          `,
          [targetUserId, automaticAssignmentMonthlyLimit]
        )
        accountLimitAfter =
          accountResult.rows[0]?.automatic_assignment_monthly_limit ?? null
      }

      await writeLevelAudit(client, {
        actor,
        user,
        action: "ministry_member.service_frequency_updated",
        entityType: "ministry_member",
        entityId: existing.id,
        ministryId,
        beforeData: {
          servingPreference: existing.serving_preference,
          monthlyFrequencyLimit: existing.monthly_frequency_limit,
          automaticAssignmentMonthlyLimit: accountLimitBefore,
          targetUserId,
        },
        afterData: {
          servingPreference: updatedResult.rows[0].serving_preference,
          monthlyFrequencyLimit:
            updatedResult.rows[0].monthly_frequency_limit,
          automaticAssignmentMonthlyLimit: accountLimitAfter,
          targetUserId,
        },
      })
      await client.query("COMMIT")
      return jsonResponse(200, {
        success: true,
        message: "Service frequency updated",
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (action === "set_can_serve") {
    if (typeof body.canServe !== "boolean") {
      return jsonResponse(400, { message: "Choose whether this member can serve" })
    }
    await client.query("BEGIN")
    try {
      const existingResult = await client.query(
        `
          SELECT id, can_serve
          FROM ministry_members
          WHERE ministry_id = $1
            AND user_id = $2
            AND status = 'active'
          LIMIT 1
          FOR UPDATE
        `,
        [ministryId, targetUserId]
      )
      const existing = existingResult.rows[0]
      if (!existing) {
        await client.query("ROLLBACK")
        return jsonResponse(404, { message: "Member not found" })
      }
      const updatedResult = await client.query(
        `
          UPDATE ministry_members
          SET can_serve = $2, updated_at = now()
          WHERE id = $1
          RETURNING id, can_serve
        `,
        [existing.id, body.canServe]
      )
      await writeLevelAudit(client, {
        actor,
        user,
        action: "ministry_member.serving_eligibility_changed",
        entityType: "ministry_member",
        entityId: existing.id,
        ministryId,
        beforeData: { canServe: existing.can_serve, targetUserId },
        afterData: {
          canServe: updatedResult.rows[0].can_serve,
          targetUserId,
        },
      })
      await client.query("COMMIT")
      return jsonResponse(200, {
        success: true,
        message: body.canServe
          ? "Member can now serve"
          : "Member is no longer eligible to serve",
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (action === "set_role") {
    const level = body.level === "admin" ? "admin" : "member"
    await client.query("BEGIN")
    try {
      const existingResult = await client.query(
        `
          SELECT id, level, status
          FROM ministry_members
          WHERE ministry_id = $1
            AND user_id = $2
            AND status = 'active'
            AND level <> 'owner'
          FOR UPDATE
        `,
        [ministryId, targetUserId]
      )
      const existing = existingResult.rows[0]
      if (!existing) {
        await client.query("ROLLBACK")
        return jsonResponse(404, { message: "Member not found" })
      }
      const result = await client.query(
        `
          UPDATE ministry_members
          SET level = $1, updated_at = now()
          WHERE id = $2
          RETURNING id, level, status
        `,
        [level, existing.id]
      )
      await writeLevelAudit(client, {
        actor,
        user,
        action: "ministry_member.role_changed",
        entityType: "ministry_member",
        entityId: existing.id,
        ministryId,
        beforeData: { ...existing, targetUserId },
        afterData: { ...result.rows[0], targetUserId },
      })
      await client.query("COMMIT")
      return jsonResponse(200, {
        success: true,
        message:
          level === "admin"
            ? "Member assigned as Ministry Admin"
            : "Member role updated",
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (action === "set_member_groups") {
    const requestedGroupIds = Array.isArray(body.groupIds)
      ? [...new Set(body.groupIds.map(String))]
      : []
    await client.query("BEGIN")
    try {
      const existingResult = await client.query(
        `
          SELECT id
          FROM ministry_members
          WHERE ministry_id = $1
            AND user_id = $2
            AND status = 'active'
          LIMIT 1
          FOR UPDATE
        `,
        [ministryId, targetUserId]
      )
      const existing = existingResult.rows[0]
      if (!existing) {
        await client.query("ROLLBACK")
        return jsonResponse(404, { message: "Member not found" })
      }
      const groupsResult = await client.query(
        `
          SELECT id, automatic_membership
          FROM ministry_groups
          WHERE ministry_id = $1 AND status = 'active'
        `,
        [ministryId]
      )
      const validIds = new Set(groupsResult.rows.map((group) => group.id))
      if (requestedGroupIds.some((id) => !validIds.has(id))) {
        await client.query("ROLLBACK")
        return jsonResponse(400, { message: "Select active groups from this ministry" })
      }
      const finalGroupIds = [...new Set([
        ...requestedGroupIds,
        ...groupsResult.rows.filter((group) => group.automatic_membership).map((group) => group.id),
      ])]
      const beforeResult = await client.query(
        `SELECT group_id FROM ministry_group_members WHERE ministry_member_id = $1`,
        [existing.id]
      )
      await client.query(`DELETE FROM ministry_group_members WHERE ministry_member_id = $1`, [existing.id])
      for (const groupId of finalGroupIds) {
        await client.query(
          `INSERT INTO ministry_group_members (group_id, ministry_member_id, added_by) VALUES ($1, $2, $3)`,
          [groupId, existing.id, actor.id]
        )
      }
      await writeLevelAudit(client, {
        actor,
        user,
        action: "ministry_member.groups_changed",
        entityType: "ministry_member",
        entityId: existing.id,
        ministryId,
        beforeData: { groupIds: beforeResult.rows.map((row) => row.group_id), targetUserId },
        afterData: { groupIds: finalGroupIds, targetUserId },
      })
      await client.query("COMMIT")
      return jsonResponse(200, {
        success: true,
        message: "Member groups updated",
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (action === "set_ministry_level") {
    const highestLevelId = cleanText(body.highestLevelId, 100) || null
    if (highestLevelId) {
      const levelResult = await client.query(
        `
          SELECT id, name, rank_order
          FROM ministry_levels
          WHERE id = $1
            AND ministry_id = $2
            AND status = 'active'
          LIMIT 1
        `,
        [highestLevelId, ministryId]
      )
      if (!levelResult.rowCount) {
        return jsonResponse(400, {
          message: "Select an active level from this ministry",
        })
      }
    }
    await client.query("BEGIN")
    try {
      const existingResult = await client.query(
        `
          SELECT
            membership.id,
            membership.highest_level_id,
            (
              SELECT name
              FROM ministry_levels
              WHERE id = membership.highest_level_id
            ) AS highest_level_name,
            (
              SELECT rank_order
              FROM ministry_levels
              WHERE id = membership.highest_level_id
            ) AS highest_level_rank
          FROM ministry_members membership
          WHERE membership.ministry_id = $1
            AND membership.user_id = $2
            AND membership.status = 'active'
          LIMIT 1
          FOR UPDATE
        `,
        [ministryId, targetUserId]
      )
      const existing = existingResult.rows[0]
      if (!existing) {
        await client.query("ROLLBACK")
        return jsonResponse(404, { message: "Member not found" })
      }

      const result = await client.query(
        `
          UPDATE ministry_members
          SET highest_level_id = $1,
              updated_at = now()
          WHERE id = $2
          RETURNING id, highest_level_id
        `,
        [highestLevelId, existing.id]
      )
      await writeLevelAudit(client, {
        actor,
        user,
        action: "ministry_member.level_granted",
        entityType: "ministry_member",
        entityId: existing.id,
        ministryId,
        beforeData: {
          highestLevelId: existing.highest_level_id,
          highestLevelName: existing.highest_level_name,
          highestLevelRank: Number(existing.highest_level_rank) || null,
        },
        afterData: {
          highestLevelId: result.rows[0].highest_level_id,
        },
      })
      await client.query("COMMIT")
      return jsonResponse(200, {
        success: true,
        message: highestLevelId
          ? "Member ministry level updated"
          : "Member ministry level cleared",
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  if (action === "remove" || isLeaving) {
    await client.query("BEGIN")
    try {
      const existingResult = await client.query(
        `
          SELECT id, level, status, can_serve, highest_level_id
          FROM ministry_members
          WHERE ministry_id = $1
            AND user_id = $2
            AND status = 'active'
            AND (level <> 'owner' OR $3 = true)
          FOR UPDATE
        `,
        [ministryId, targetUserId, isLeaving]
      )
      const existing = existingResult.rows[0]
      if (!existing) {
        await client.query("ROLLBACK")
        return jsonResponse(404, { message: "Member not found" })
      }
      const result = await client.query(
        `
          UPDATE ministry_members
          SET status = 'inactive', updated_at = now()
          WHERE id = $1
          RETURNING id, level, status, can_serve, highest_level_id
        `,
        [existing.id]
      )
      await writeLevelAudit(client, {
        actor,
        user,
        action: isLeaving ? "ministry_member.left" : "ministry_member.removed",
        entityType: "ministry_member",
        entityId: existing.id,
        ministryId,
        beforeData: { ...existing, targetUserId },
        afterData: { ...result.rows[0], targetUserId },
      })
      if (actor.id !== user.id && isLeaving) {
        await client.query(
          `
            INSERT INTO managed_profile_audit (
              actor_user_id, subject_user_id, action, entity_type, entity_id
            ) VALUES ($1, $2, 'membership.left', 'ministry', $3)
          `,
          [actor.id, user.id, ministryId]
        )
      }
      await client.query("COMMIT")
      return jsonResponse(200, {
        success: true,
        message: isLeaving
          ? "You left the ministry"
          : "Member removed from this ministry",
      })
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {})
      throw error
    }
  }

  return jsonResponse(400, { message: "Unknown membership action" })
}

const handler = async (event) => {
  if (!["GET", "POST", "PATCH"].includes(event.httpMethod)) {
    return jsonResponse(405, { message: "Method not allowed" })
  }

  const connectionString = process.env.MINISTRY_DATABASE_URL
  const jwtSecret = process.env.JWT_SECRET_KEY
  if (!connectionString || !jwtSecret) {
    return jsonResponse(500, {
      message: "Ministry membership is not configured",
    })
  }

  let payload
  try {
    payload = getMinistryTokenPayload(event, jwtSecret)
  } catch (error) {
    return jsonResponse(401, { message: "Session expired" })
  }

  const client = new Client({
    connectionString,
    ssl: { rejectUnauthorized: false },
  })

  try {
    await client.connect()
    const context = await getMinistryIdentityContext(client, payload)
    if (!context)
      return jsonResponse(401, { message: "Ministry access is inactive" })
    const user = context.user

    if (event.httpMethod === "GET") {
      if (event.queryStringParameters?.accessRequests === "count") {
        return jsonResponse(200, { count: context.isEmailLinkSession ? 0 :
          await listPendingAccessRequests(client, user, { countOnly: true }) })
      }
      if (event.queryStringParameters?.accessRequests === "true") {
        if (context.isEmailLinkSession) return jsonResponse(200, { requests: [] })
        const requests = await listPendingAccessRequests(client, user)
        if (!requests.length) return jsonResponse(200, { requests: [] })
        const managed = await getManagedMinistries(client, user)
        return jsonResponse(200, { transferMinistries: await transferDestinations(client), requests: requests.map((request) => ({
          id: request.id, revision: request.revision, firstName: request.first_name, lastName: request.last_name,
          eventTitle: request.event_title, eventId: request.event_id,
          ministryId: request.source_ministry_id || request.ministry_id,
          ministryName: request.requested_ministry_name,
          fixedMinistry: Boolean(request.source_ministry_id),
          hasExistingAccount: Boolean(request.existing_user_id),
          ministries: request.source_ministry_id
            ? managed.filter((ministry) => ministry.id === request.source_ministry_id)
            : request.event_ministry_ids?.length
            ? managed.filter((ministry) => request.event_ministry_ids.includes(ministry.id))
            : managed,
        })) })
      }
      const ministryId = event.queryStringParameters?.ministryId?.toString()
      if (!ministryId)
        return jsonResponse(400, { message: "Ministry is required" })
      return await listMembers(client, user, ministryId, ["password", "passkey"].includes(context.authMethod))
    }

    if (context.isEmailLinkSession) {
      return jsonResponse(403, {
        message:
          "Sign in with your username and password to approve members or change member access.",
      })
    }

    const body = parseBody(event)
    if (!body) return jsonResponse(400, { message: "Invalid request" })
    const managedMinistries = await getManagedMinistries(client, user)

    if (event.httpMethod === "POST") {
      return await createInvitation(
        client,
        event,
        user,
        context.actor,
        managedMinistries,
        body
      )
    }
    return await updateMembership(
      client,
      event,
      user,
      context.actor,
      managedMinistries,
      body
    )
  } catch (error) {
    if (error.status === 409) return jsonResponse(409, { message: error.message })
    console.error("Unable to manage ministry members:", error)
    if (error.code === "23505") {
      return jsonResponse(409, {
        message: "A ministry level with this name already exists",
      })
    }
    return jsonResponse(500, {
      message:
        error.message === "Invitation email is not configured"
          ? error.message
          : "Unable to update ministry membership",
    })
  } finally {
    await client.end().catch(() => {})
  }
}

exports.handler = handler
exports.default = createGatsbyHandler(handler)
