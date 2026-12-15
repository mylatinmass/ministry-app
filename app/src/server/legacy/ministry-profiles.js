const { Client } = require("pg")
const { createGatsbyHandler } = require("./helper/gatsby-function-adapter")
const {
  createMinistryToken,
  getMinistryIdentityContext,
  getMinistryTokenPayload,
  toPublicMinistryUser,
} = require("./helper/ministry-auth")
const {
  createInvitationToken,
  hashInvitationToken,
  isValidEmail,
  normalizeEmail,
} = require("./helper/ministry-invitations")
const {
  buildGuardianLinkUrl,
  buildSeparationUrl,
  sendGuardianLinkEmail,
  sendProfileSeparationEmail,
} = require("./helper/managed-profile-email")
const {
  buildMembershipRequestUrl,
  sendMembershipRequestEmail,
} = require("./helper/managed-profile-membership-email")
const {
  sendChildApplicationEmail,
} = require("./helper/managed-profile-application-email")
const {
  queueKlaviyoProfileSync,
} = require("./helper/klaviyo-profile-sync")

const jsonResponse = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify(body),
})

const parseBody = (event) => {
  try {
    return JSON.parse(event.body || "{}")
  } catch (error) {
    return null
  }
}

const cleanName = (value) => value?.toString().trim().replace(/\s+/g, " ") || ""

const CHILD_PROFILE_CALENDAR_COLORS = new Set([
  "#D32F2F", "#EC407A", "#8E24AA", "#3949AB",
  "#1E88E5", "#00BCD4", "#00897B", "#43A047",
  "#C0CA33", "#FDD835", "#C49A00", "#827717",
  "#6D4C41", "#9E9E9E", "#455A64", "#000000",
])

const audit = (client, actorId, subjectId, action, entityType, entityId, metadata = {}) =>
  client.query(
    `
      INSERT INTO managed_profile_audit (
        actor_user_id, subject_user_id, action, entity_type, entity_id, metadata
      )
      VALUES ($1, $2, $3, $4, $5, $6::JSONB)
    `,
    [actorId, subjectId, action, entityType || null, entityId || null, JSON.stringify(metadata)]
  )

const loadUnreadAlertCounts = async (client, actorId) => {
  try {
    return await client.query(
      `
        SELECT alert.subject_user_id, count(*)::INT AS unread_count
        FROM ministry_alerts alert
        WHERE alert.read_at IS NULL
          AND alert.recipient_user_id = $1
          AND (
            alert.subject_user_id = $1
            OR EXISTS (
              SELECT 1 FROM managed_profiles profile
              WHERE profile.guardian_user_id = $1
                AND profile.child_user_id = alert.subject_user_id
                AND profile.status IN ('active', 'separation_pending')
            )
          )
        GROUP BY alert.subject_user_id
      `,
      [actorId]
    )
  } catch (error) {
    if (error.code === "42P01" || /relation .*ministry_alerts.*does not exist/i.test(error.message)) {
      return { rows: [] }
    }
    throw error
  }
}

const listProfiles = async (client, context) => {
  const [childrenResult, ministriesResult, requestsResult, alertsResult, requestableMinistriesResult, guardiansResult] = await Promise.all([
    client.query(
      `
        SELECT
          mp.id AS relationship_id,
          mp.status AS relationship_status,
          mp.calendar_color,
          child.id,
          child.first_name,
          child.last_name,
          child.username,
          child.global_role,
          child.appearance_theme,
          child.status,
          COALESCE((
            SELECT array_agg(membership.ministry_id)
            FROM ministry_members membership
            WHERE membership.user_id = child.id
              AND membership.status = 'active'
          ), ARRAY[]::UUID[]) AS active_ministry_ids,
          (
            SELECT count(*)::INT
            FROM managed_profiles guardian_link
            WHERE guardian_link.child_user_id = child.id
              AND guardian_link.status IN ('active', 'separation_pending')
          ) AS guardian_count,
          EXISTS (
            SELECT 1
            FROM managed_profile_link_invitations link_invite
            WHERE link_invite.child_user_id = child.id
              AND link_invite.invited_by_guardian_user_id = $1
              AND link_invite.status = 'pending'
              AND link_invite.expires_at > now()
          ) AS has_pending_guardian_invitation,
          (
            SELECT separation.new_email
            FROM managed_profile_separations separation
            WHERE separation.child_user_id = child.id
              AND separation.status = 'pending'
            ORDER BY separation.created_at DESC
            LIMIT 1
          ) AS separation_email
        FROM managed_profiles mp
        JOIN ministry_accounts child ON child.id = mp.child_user_id
        WHERE mp.guardian_user_id = $1
          AND mp.status IN ('active', 'separation_pending')
        ORDER BY lower(child.first_name), lower(child.last_name)
      `,
      [context.actor.id]
    ),
    client.query(
      `
        SELECT id, name, slug
        FROM ministries
        WHERE status = 'active'
          AND lower(COALESCE(slug, '')) NOT IN ('ceremony', 'sacred-music', 'choir')
          AND lower(name) NOT IN ('ceremony', 'sacred music', 'choir')
        ORDER BY lower(name)
      `
    ),
    client.query(
      `
        SELECT request.id, request.child_user_id, request.ministry_id,
          request.status, m.name AS ministry_name
        FROM managed_profile_membership_requests request
        JOIN ministries m ON m.id = request.ministry_id
        WHERE request.guardian_user_id = $1
          AND request.status = 'pending'
        ORDER BY request.requested_at DESC
      `,
      [context.actor.id]
    ),
    loadUnreadAlertCounts(client, context.actor.id),
    client.query(
      `
        SELECT ministry.id, ministry.name, ministry.slug
        FROM ministries ministry
        WHERE ministry.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM ministry_members membership
            WHERE membership.ministry_id = ministry.id
              AND membership.user_id = $1
              AND membership.status = 'active'
          )
          AND NOT EXISTS (
            SELECT 1 FROM managed_profile_membership_requests request
            WHERE request.ministry_id = ministry.id
              AND request.child_user_id = $1
              AND request.status = 'pending'
          )
          AND lower(COALESCE(ministry.slug, '')) NOT IN ('ceremony', 'sacred-music', 'choir')
          AND lower(ministry.name) NOT IN ('ceremony', 'sacred music', 'choir')
        ORDER BY lower(ministry.name)
      `,
      [context.user.id]
    ),
    client.query(
      `
        SELECT
          link.child_user_id,
          guardian.id,
          guardian.first_name,
          guardian.last_name
        FROM managed_profiles link
        JOIN ministry_accounts guardian ON guardian.id = link.guardian_user_id
        WHERE link.status IN ('active', 'separation_pending')
          AND EXISTS (
            SELECT 1
            FROM managed_profiles actor_link
            WHERE actor_link.child_user_id = link.child_user_id
              AND actor_link.guardian_user_id = $1
              AND actor_link.status IN ('active', 'separation_pending')
          )
        ORDER BY lower(guardian.first_name), lower(guardian.last_name)
      `,
      [context.actor.id]
    ),
  ])

  const unreadCounts = new Map(
    alertsResult.rows.map((row) => [row.subject_user_id, Number(row.unread_count || 0)])
  )
  const guardiansByChild = guardiansResult.rows.reduce((profiles, row) => {
    const guardians = profiles.get(row.child_user_id) || []
    guardians.push({
      id: row.id,
      firstName: row.first_name,
      lastName: row.last_name,
      isCurrentGuardian: row.id === context.actor.id,
    })
    profiles.set(row.child_user_id, guardians)
    return profiles
  }, new Map())

  return {
    actor: toPublicMinistryUser(context.actor),
    activeProfile: {
      ...toPublicMinistryUser(context.user),
      appearanceTheme: context.actor.appearance_theme || "light",
    },
    profiles: [
      {
        ...toPublicMinistryUser(context.actor),
        isGuardian: true,
        relationshipStatus: "self",
        alertCount: unreadCounts.get(context.actor.id) || 0,
      },
      ...childrenResult.rows.map((row) => ({
        id: row.id,
        firstName: row.first_name,
        lastName: row.last_name,
        username: row.username,
        globalRole: row.global_role,
        appearanceTheme: context.actor.appearance_theme || "light",
        status: row.status,
        isGuardian: false,
        relationshipId: row.relationship_id,
        relationshipStatus: row.relationship_status,
        calendarColor: row.calendar_color || null,
        guardianCount: Number(row.guardian_count || 1),
        guardians: guardiansByChild.get(row.id) || [],
        activeMinistryIds: row.active_ministry_ids || [],
        hasPendingGuardianInvitation: Boolean(row.has_pending_guardian_invitation),
        separationEmail: row.separation_email || "",
        alertCount: unreadCounts.get(row.id) || 0,
      })),
    ],
    ministries: ministriesResult.rows,
    requestableMinistries: requestableMinistriesResult.rows,
    membershipRequests: requestsResult.rows.map((row) => ({
      id: row.id,
      profileId: row.child_user_id,
      ministryId: row.ministry_id,
      ministryName: row.ministry_name,
      status: row.status,
    })),
  }
}

const createChild = async (client, actor, body) => {
  const firstName = cleanName(body.firstName)
  const lastName = cleanName(body.lastName)
  if (!firstName || !lastName) {
    return jsonResponse(400, { message: "First and last name are required" })
  }
  if (firstName.length > 100 || lastName.length > 100) {
    return jsonResponse(400, { message: "Names must be 100 characters or fewer" })
  }

  await client.query("BEGIN")
  try {
    const userResult = await client.query(
      `
        INSERT INTO ministry_accounts (
          first_name, last_name, global_role, status,
          notification_email_enabled,
          notification_reminders_enabled,
          notification_schedule_changes_enabled,
          notification_announcements_enabled,
          notification_volunteer_opportunities_enabled
        )
        VALUES (
          $1, $2, 'regular', 'pending',
          true, true, true, true, true
        )
        RETURNING id
      `,
      [firstName, lastName]
    )
    const childId = userResult.rows[0].id
    const relationshipResult = await client.query(
      `
        INSERT INTO managed_profiles (guardian_user_id, child_user_id)
        VALUES ($1, $2)
        RETURNING id
      `,
      [actor.id, childId]
    )
    await audit(
      client,
      actor.id,
      childId,
      "managed_profile.created",
      "managed_profile",
      relationshipResult.rows[0].id
    )
    await queueKlaviyoProfileSync(client, childId)
    await client.query("COMMIT")
    const reviewers = await client.query(
      `
        SELECT DISTINCT first_name, lower(btrim(email)) AS email
        FROM ministry_accounts
        WHERE status = 'active'
          AND global_role IN ('owner', 'super_admin')
          AND NULLIF(btrim(email), '') IS NOT NULL
      `
    )
    const guardianName = [actor.first_name, actor.last_name]
      .filter(Boolean)
      .join(" ")
    const childName = `${firstName} ${lastName}`
    const deliveries = await Promise.allSettled(
      reviewers.rows.map((reviewer) =>
        sendChildApplicationEmail({
          email: reviewer.email,
          reviewerFirstName: reviewer.first_name,
          childName,
          guardianName,
        })
      )
    )
    deliveries.forEach((delivery) => {
      if (delivery.status === "rejected") {
        console.error("Unable to email child application reviewer:", delivery.reason)
      }
    })
    return jsonResponse(201, {
      success: true,
      profileId: childId,
      message: "Child submitted for app approval",
    })
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  }
}

const updateCalendarColor = async (client, actor, body) => {
  const childId = body.profileId?.toString()
  const calendarColor = body.calendarColor?.toString().toUpperCase()
  if (!childId || !CHILD_PROFILE_CALENDAR_COLORS.has(calendarColor)) {
    return jsonResponse(400, {
      message: "Choose one of the available calendar colors",
    })
  }

  const result = await client.query(
    `
      UPDATE managed_profiles
      SET calendar_color = $3, updated_at = now()
      WHERE guardian_user_id = $1
        AND child_user_id = $2
        AND status IN ('active', 'separation_pending')
      RETURNING id
    `,
    [actor.id, childId, calendarColor]
  )
  if (!result.rowCount) {
    return jsonResponse(403, { message: "Child profile access denied" })
  }
  await audit(
    client,
    actor.id,
    childId,
    "managed_profile.calendar_color_updated",
    "managed_profile",
    result.rows[0].id,
    { calendarColor }
  )
  return jsonResponse(200, {
    success: true,
    message: "Calendar color updated",
    calendarColor,
  })
}

const inviteGuardian = async (client, event, actor, body) => {
  const childId = body.profileId?.toString()
  const email = normalizeEmail(body.email)
  if (!childId || !isValidEmail(email)) {
    return jsonResponse(400, { message: "Child profile and a valid account email are required" })
  }

  const detailsResult = await client.query(
    `
      SELECT child.first_name, child.last_name
      FROM managed_profiles profile
      JOIN ministry_accounts child ON child.id = profile.child_user_id
      WHERE profile.guardian_user_id = $1
        AND profile.child_user_id = $2
        AND profile.status = 'active'
      LIMIT 1
    `,
    [actor.id, childId]
  )
  if (!detailsResult.rowCount) {
    return jsonResponse(403, { message: "Child profile access denied" })
  }

  const inviteeResult = await client.query(
    `
      SELECT id, first_name, last_name
      FROM ministry_accounts
      WHERE lower(btrim(email)) = $1
        AND status = 'active'
      LIMIT 1
    `,
    [email]
  )
  if (!inviteeResult.rowCount) {
    return jsonResponse(404, {
      message: "No active Ministry account uses that email. Ask the other guardian to create an account first.",
    })
  }
  const invitee = inviteeResult.rows[0]
  if (invitee.id === actor.id) {
    return jsonResponse(409, { message: "This child is already linked to your account" })
  }
  if (invitee.id === childId) {
    return jsonResponse(409, { message: "A child profile cannot be its own guardian" })
  }

  const existingLink = await client.query(
    `
      SELECT 1
      FROM managed_profiles
      WHERE guardian_user_id = $1
        AND child_user_id = $2
        AND status IN ('active', 'separation_pending')
      LIMIT 1
    `,
    [invitee.id, childId]
  )
  if (existingLink.rowCount) {
    return jsonResponse(409, { message: "This child is already linked to that guardian" })
  }

  const token = createInvitationToken()
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  const child = detailsResult.rows[0]
  let invitationId
  await client.query("BEGIN")
  try {
    await client.query(
      `
        UPDATE managed_profile_link_invitations
        SET status = 'revoked', responded_at = now(), updated_at = now()
        WHERE child_user_id = $1
          AND lower(invitee_email) = $2
          AND status = 'pending'
      `,
      [childId, email]
    )
    const invitationResult = await client.query(
      `
        INSERT INTO managed_profile_link_invitations (
          child_user_id, invited_by_guardian_user_id, invitee_email,
          token_hash, expires_at
        ) VALUES ($1, $2, $3, $4, $5)
        RETURNING id
      `,
      [childId, actor.id, email, hashInvitationToken(token), expiresAt]
    )
    invitationId = invitationResult.rows[0].id
    await audit(
      client,
      actor.id,
      childId,
      "guardian_link.invited",
      "managed_profile_link_invitation",
      invitationId,
      { inviteeUserId: invitee.id }
    )
    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  }

  try {
    await sendGuardianLinkEmail({
      email,
      guardianFirstName: invitee.first_name,
      invitedByName: [actor.first_name, actor.last_name].filter(Boolean).join(" "),
      childName: [child.first_name, child.last_name].filter(Boolean).join(" "),
      responseUrl: buildGuardianLinkUrl(event, token),
    })
  } catch (error) {
    await client.query(
      `UPDATE managed_profile_link_invitations SET status = 'revoked', responded_at = now(), updated_at = now() WHERE id = $1`,
      [invitationId]
    )
    throw error
  }

  return jsonResponse(201, {
    success: true,
    message: "Guardian profile invitation sent",
  })
}

const unlinkGuardian = async (client, actor, body) => {
  const childId = body.profileId?.toString()
  const guardianId = body.guardianId?.toString() || actor.id
  if (!childId) return jsonResponse(400, { message: "Child profile is required" })

  await client.query("BEGIN")
  try {
    const actorRelationshipResult = await client.query(
      `
        SELECT id
        FROM managed_profiles
        WHERE guardian_user_id = $1
          AND child_user_id = $2
          AND status IN ('active', 'separation_pending')
        LIMIT 1
        FOR UPDATE
      `,
      [actor.id, childId]
    )
    if (!actorRelationshipResult.rowCount) {
      await client.query("ROLLBACK")
      return jsonResponse(404, { message: "This child is not linked to your account" })
    }
    const relationshipResult = await client.query(
      `
        SELECT id
        FROM managed_profiles
        WHERE guardian_user_id = $1
          AND child_user_id = $2
          AND status IN ('active', 'separation_pending')
        LIMIT 1
        FOR UPDATE
      `,
      [guardianId, childId]
    )
    if (!relationshipResult.rowCount) {
      await client.query("ROLLBACK")
      return jsonResponse(404, { message: "That parent or guardian is no longer linked" })
    }
    const remainingResult = await client.query(
      `
        SELECT count(*)::INT AS guardian_count
        FROM managed_profiles
        WHERE child_user_id = $1
          AND guardian_user_id <> $2
          AND status IN ('active', 'separation_pending')
      `,
      [childId, guardianId]
    )
    if (Number(remainingResult.rows[0]?.guardian_count || 0) < 1) {
      await client.query("ROLLBACK")
      return jsonResponse(409, {
        message: "Link another guardian first, or use independent account activation. A managed child must retain one guardian.",
      })
    }

    const relationshipId = relationshipResult.rows[0].id
    await client.query(
      `UPDATE managed_profiles SET status = 'inactive', ended_at = now(), updated_at = now() WHERE id = $1`,
      [relationshipId]
    )
    await client.query(
      `
        UPDATE managed_profile_link_invitations
        SET status = 'revoked', responded_at = now(), updated_at = now()
        WHERE child_user_id = $1
          AND invited_by_guardian_user_id = $2
          AND status = 'pending'
      `,
      [childId, actor.id]
    )
    await audit(
      client,
      actor.id,
      childId,
      "guardian_link.unlinked",
      "managed_profile",
      relationshipId,
      { removedGuardianUserId: guardianId }
    )
    await client.query("COMMIT")
    return jsonResponse(200, {
      success: true,
      message: guardianId === actor.id
        ? "Child profile unlinked from your account"
        : "Parent or guardian link removed",
    })
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  }
}

const leaveMinistry = async (client, actor, body) => {
  const childId = body.profileId?.toString()
  const ministryId = body.ministryId?.toString()
  if (!childId || !ministryId) {
    return jsonResponse(400, { message: "Child profile and ministry are required" })
  }

  await client.query("BEGIN")
  try {
    const accessResult = await client.query(
      `
        SELECT child.first_name, child.last_name, ministry.name AS ministry_name,
          membership.id AS membership_id
        FROM managed_profiles profile
        JOIN ministry_accounts child ON child.id = profile.child_user_id
        JOIN ministry_members membership ON membership.user_id = child.id
        JOIN ministries ministry ON ministry.id = membership.ministry_id
        WHERE profile.guardian_user_id = $1
          AND profile.child_user_id = $2
          AND profile.status IN ('active', 'separation_pending')
          AND membership.ministry_id = $3
          AND membership.status = 'active'
          AND ministry.status = 'active'
        LIMIT 1
        FOR UPDATE OF profile, membership
      `,
      [actor.id, childId, ministryId]
    )
    if (!accessResult.rowCount) {
      await client.query("ROLLBACK")
      return jsonResponse(404, { message: "This profile does not have active access to that ministry" })
    }
    const membership = accessResult.rows[0]
    const childName = [membership.first_name, membership.last_name]
      .filter(Boolean)
      .join(" ")

    const requestsResult = await client.query(
      `
        INSERT INTO assignment_change_requests (
          assignment_id, subject_user_id, requested_by_user_id, reason,
          request_type, request_source, previous_assignment_status,
          ministry_id, event_id, responsibility_id,
          minimum_level_rank, expires_at
        )
        SELECT assignment.id, assignment.user_id, $1,
          $2, 'substitute', 'ministry_leave', assignment.status,
          $3, event.id, responsibility.id,
          greatest(
            COALESCE(member_level.rank_order, 0),
            COALESCE(required_level.rank_order, 0)
          ),
          event.start_time
        FROM responsibility_assignments assignment
        JOIN event_responsibilities responsibility
          ON responsibility.id = assignment.responsibility_id
        JOIN events event ON event.id = assignment.event_id
        LEFT JOIN ministry_members member_access
          ON member_access.user_id = assignment.user_id
         AND member_access.ministry_id = $3
        LEFT JOIN ministry_levels member_level
          ON member_level.id = member_access.highest_level_id
        LEFT JOIN ministry_levels required_level
          ON required_level.id = responsibility.required_ministry_level_id
        WHERE assignment.user_id = $4
          AND COALESCE(responsibility.ministry_id, event.ministry_id) = $3
          AND assignment.status IN ('pending', 'assigned', 'confirmed')
          AND event.status IN ('draft', 'published')
          AND event.start_time > now()
          AND NOT EXISTS (
            SELECT 1
            FROM assignment_change_requests existing
            WHERE existing.assignment_id = assignment.id
              AND existing.status = 'pending'
          )
        RETURNING id, assignment_id
      `,
      [
        actor.id,
        `${childName} left the ${membership.ministry_name} ministry.`,
        ministryId,
        childId,
      ]
    )
    const requestIds = requestsResult.rows.map((request) => request.id)
    if (requestIds.length) {
      await client.query(
        `
          INSERT INTO assignment_substitution_offers (
            change_request_id, recipient_user_id
          )
          SELECT request.id, candidate.user_id
          FROM assignment_change_requests request
          JOIN responsibility_assignments assignment
            ON assignment.id = request.assignment_id
          JOIN event_responsibilities responsibility
            ON responsibility.id = request.responsibility_id
          JOIN ministry_members candidate
            ON candidate.ministry_id = request.ministry_id
           AND candidate.status = 'active'
           AND candidate.can_serve = true
           AND candidate.serving_preference <> 'cannot_serve'
           AND candidate.user_id <> request.subject_user_id
          JOIN ministry_accounts member
            ON member.id = candidate.user_id
           AND member.status = 'active'
          LEFT JOIN ministry_levels candidate_level
            ON candidate_level.id = candidate.highest_level_id
          WHERE request.id = ANY($1::UUID[])
            AND responsibility.substitution_allowed = true
            AND COALESCE(candidate_level.rank_order, 0) >= request.minimum_level_rank
            AND (
              responsibility.required_group_id IS NULL
              OR EXISTS (
                SELECT 1
                FROM ministry_group_members group_member
                WHERE group_member.ministry_member_id = candidate.id
                  AND group_member.group_id = responsibility.required_group_id
              )
            )
          ON CONFLICT (change_request_id, recipient_user_id) DO NOTHING
        `,
        [requestIds]
      )
      await client.query(
        `
          UPDATE responsibility_assignments
          SET status = 'change_requested', updated_at = now()
          WHERE id = ANY($1::UUID[])
        `,
        [requestsResult.rows.map((request) => request.assignment_id)]
      )
    }

    await client.query(
      `
        UPDATE ministry_members
        SET status = 'inactive', can_serve = false, updated_at = now()
        WHERE id = $1
      `,
      [membership.membership_id]
    )

    const adminsResult = await client.query(
      `
        SELECT DISTINCT account.id
        FROM ministry_accounts account
        LEFT JOIN ministry_members admin_membership
          ON admin_membership.user_id = account.id
         AND admin_membership.ministry_id = $1
         AND admin_membership.status = 'active'
        WHERE account.status = 'active'
          AND (
            account.global_role IN ('owner', 'super_admin')
            OR admin_membership.level IN ('owner', 'admin')
          )
      `,
      [ministryId]
    )
    if (adminsResult.rowCount) {
      const bodyText = `${childName} left ${membership.ministry_name}. ${requestIds.length} upcoming ${requestIds.length === 1 ? "assignment now needs" : "assignments now need"} a substitute.`
      const messageResult = await client.query(
        `
          INSERT INTO ministry_messages (
            ministry_id, audience_scope, channel, subject, body,
            created_by_actor_id, created_by_profile_id
          ) VALUES ($1, 'members', 'telegram', NULL, $2, $3, $4)
          RETURNING id
        `,
        [ministryId, bodyText, actor.id, childId]
      )
      const messageId = messageResult.rows[0].id
      for (const admin of adminsResult.rows) {
        await client.query(
          `
            INSERT INTO ministry_message_selected_members (message_id, profile_user_id)
            VALUES ($1, $2)
            ON CONFLICT (message_id, profile_user_id) DO NOTHING
          `,
          [messageId, admin.id]
        )
        await client.query(
          `
            INSERT INTO ministry_message_recipients (
              message_id, profile_user_id, delivery_account_user_id,
              is_delivery_target, delivery_status, last_error
            ) VALUES ($1, $2, $2, false, 'skipped', 'in_app_only')
            ON CONFLICT (
              message_id, profile_user_id, delivery_account_user_id
            ) DO NOTHING
          `,
          [messageId, admin.id]
        )
      }
    }

    await audit(
      client,
      actor.id,
      childId,
      "membership.left",
      "ministry",
      ministryId,
      { substituteRequestCount: requestIds.length }
    )
    await client.query("COMMIT")
    return jsonResponse(200, {
      success: true,
      message: `Left ${membership.ministry_name}. ${requestIds.length} upcoming ${requestIds.length === 1 ? "assignment is" : "assignments are"} requesting a substitute.`,
      substituteRequestCount: requestIds.length,
    })
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  }
}

const removePendingChild = async (client, actor, body) => {
  const childId = body.profileId?.toString()
  if (!childId) return jsonResponse(400, { message: "Child profile is required" })

  await client.query("BEGIN")
  try {
    const relationshipResult = await client.query(
      `
        SELECT profile.id, child.first_name, child.last_name, child.status,
          (
            SELECT count(*)::INT
            FROM managed_profiles linked_profile
            WHERE linked_profile.child_user_id = child.id
              AND linked_profile.status IN ('active', 'separation_pending')
          ) AS guardian_count,
          EXISTS (
            SELECT 1
            FROM ministry_members membership
            WHERE membership.user_id = child.id
              AND membership.status IN ('active', 'pending')
          ) AS has_membership,
          EXISTS (
            SELECT 1
            FROM responsibility_assignments assignment
            WHERE assignment.user_id = child.id
              AND assignment.status NOT IN ('declined', 'cancelled')
          ) AS has_assignment
        FROM managed_profiles profile
        JOIN ministry_accounts child ON child.id = profile.child_user_id
        WHERE profile.guardian_user_id = $1
          AND profile.child_user_id = $2
          AND profile.status = 'active'
        LIMIT 1
        FOR UPDATE
      `,
      [actor.id, childId]
    )
    if (!relationshipResult.rowCount) {
      await client.query("ROLLBACK")
      return jsonResponse(404, { message: "This child is not linked to your account" })
    }

    const child = relationshipResult.rows[0]
    if (child.status !== "pending") {
      await client.query("ROLLBACK")
      return jsonResponse(409, {
        message: "Only a child awaiting app approval can be removed. Active profiles must be unlinked or activated independently.",
      })
    }
    if (Number(child.guardian_count || 0) !== 1) {
      await client.query("ROLLBACK")
      return jsonResponse(409, { message: "This child is linked to another guardian and cannot be removed" })
    }
    if (child.has_membership || child.has_assignment) {
      await client.query("ROLLBACK")
      return jsonResponse(409, {
        message: "This child already has ministry activity and cannot be removed. Contact a super admin for help.",
      })
    }

    await client.query(
      `
        UPDATE managed_profile_membership_requests
        SET status = 'cancelled', updated_at = now()
        WHERE child_user_id = $1
          AND guardian_user_id = $2
          AND status = 'pending'
      `,
      [childId, actor.id]
    )
    await client.query(
      `
        UPDATE managed_profile_link_invitations
        SET status = 'revoked', responded_at = now(), updated_at = now()
        WHERE child_user_id = $1
          AND status = 'pending'
      `,
      [childId]
    )
    await client.query(
      `UPDATE managed_profiles SET status = 'inactive', ended_at = now(), updated_at = now() WHERE id = $1`,
      [child.id]
    )
    await client.query(
      `UPDATE ministry_accounts SET status = 'inactive', updated_at = now() WHERE id = $1 AND status = 'pending'`,
      [childId]
    )
    await audit(
      client,
      actor.id,
      childId,
      "managed_profile.removed",
      "managed_profile",
      child.id,
      { previousStatus: "pending" }
    )
    await queueKlaviyoProfileSync(client, childId)
    await client.query("COMMIT")
    return jsonResponse(200, {
      success: true,
      message: `${[child.first_name, child.last_name].filter(Boolean).join(" ")} removed`,
    })
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  }
}

const createReviewerNotifications = async (
  client,
  event,
  requestId,
  ministryId,
  childId,
  actor
) => {
  const [detailsResult, reviewersResult] = await Promise.all([
    client.query(
      `
        SELECT m.name AS ministry_name,
          child.first_name AS child_first_name,
          child.last_name AS child_last_name
        FROM ministries m
        JOIN ministry_accounts child ON child.id = $2
        WHERE m.id = $1
      `,
      [ministryId, childId]
    ),
    client.query(
      `
        SELECT DISTINCT u.id, u.first_name, lower(btrim(u.email)) AS email
        FROM ministry_accounts u
        WHERE u.status = 'active'
          AND NULLIF(btrim(u.email), '') IS NOT NULL
          AND (
            u.global_role IN ('owner', 'super_admin')
            OR EXISTS (
              SELECT 1 FROM ministry_members mm
              WHERE mm.user_id = u.id
                AND mm.ministry_id = $1
                AND mm.status = 'active'
                AND mm.level IN ('owner', 'admin')
            )
          )
        ORDER BY u.id
      `,
      [ministryId]
    ),
  ])
  const details = detailsResult.rows[0]
  if (!details || !reviewersResult.rowCount) {
    throw new Error("No ministry leaders with email addresses are available")
  }
  const reviewers = reviewersResult.rows.filter(
    (reviewer, index, all) =>
      all.findIndex((candidate) => candidate.email === reviewer.email) === index
  )
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  const guardianName = [actor.first_name, actor.last_name].filter(Boolean).join(" ")
  const childName = [details.child_first_name, details.child_last_name]
    .filter(Boolean)
    .join(" ")
  const notifications = []
  for (const reviewer of reviewers) {
    const token = createInvitationToken()
    const recipientResult = await client.query(
      `
        INSERT INTO managed_profile_membership_request_recipients (
          request_id, reviewer_user_id, token_hash, expires_at
        ) VALUES ($1, $2, $3, $4)
        ON CONFLICT (request_id, reviewer_user_id) DO NOTHING
        RETURNING id
      `,
      [requestId, reviewer.id, hashInvitationToken(token), expiresAt]
    )
    if (recipientResult.rowCount) {
      notifications.push({
        recipientId: recipientResult.rows[0].id,
        reviewer,
        token,
        expiresAt,
        guardianName,
        childName,
        ministryName: details.ministry_name,
      })
    }
  }
  return notifications
}

const deliverReviewerNotifications = async (client, event, notifications) => {
  let delivered = 0
  for (const notification of notifications) {
    try {
      await sendMembershipRequestEmail({
        email: notification.reviewer.email,
        reviewerFirstName: notification.reviewer.first_name,
        childName: notification.childName,
        guardianName: notification.guardianName,
        ministryName: notification.ministryName,
        acceptUrl: buildMembershipRequestUrl(event, notification.token, "accept"),
        declineUrl: buildMembershipRequestUrl(event, notification.token, "decline"),
        expiresAt: notification.expiresAt,
      })
      await client.query(
        `UPDATE managed_profile_membership_request_recipients SET emailed_at = now() WHERE id = $1`,
        [notification.recipientId]
      )
      delivered += 1
    } catch (error) {
      console.error("Unable to email membership request reviewer:", error)
    }
  }
  return delivered
}

const requestMembership = async (client, event, actor, body, allowAnyActiveMinistry = false) => {
  const childId = body.profileId?.toString()
  const ministryId = body.ministryId?.toString()
  if (!childId || !ministryId) {
    return jsonResponse(400, { message: "Profile and ministry are required" })
  }
  const relationship = await client.query(
    `SELECT 1 FROM managed_profiles WHERE guardian_user_id = $1 AND child_user_id = $2 AND status = 'active'`,
    [actor.id, childId]
  )
  if (!relationship.rowCount) return jsonResponse(403, { message: "Profile access denied" })

  const eligible = allowAnyActiveMinistry || ["owner", "super_admin"].includes(actor.global_role)
    ? await client.query(`SELECT 1 FROM ministries WHERE id = $1 AND status = 'active'`, [ministryId])
    : await client.query(
        `SELECT 1 FROM ministry_members WHERE user_id = $1 AND ministry_id = $2 AND status = 'active'`,
        [actor.id, ministryId]
      )
  if (!eligible.rowCount) return jsonResponse(403, { message: "You cannot request this ministry" })

  const existing = await client.query(
    `SELECT 1 FROM ministry_members WHERE user_id = $1 AND ministry_id = $2 AND status = 'active'`,
    [childId, ministryId]
  )
  if (existing.rowCount) return jsonResponse(409, { message: "This profile is already a member" })

  const pendingResult = await client.query(
    `
      SELECT request.id,
        (SELECT count(*) FROM managed_profile_membership_request_recipients recipient
         WHERE recipient.request_id = request.id) AS recipient_count
      FROM managed_profile_membership_requests request
      WHERE request.child_user_id = $1 AND request.ministry_id = $2
        AND request.status = 'pending'
      LIMIT 1
    `,
    [childId, ministryId]
  )
  if (pendingResult.rowCount && Number(pendingResult.rows[0].recipient_count) > 0) {
    return jsonResponse(409, { message: "This membership request is already awaiting a leader response" })
  }

  let requestId = pendingResult.rows[0]?.id
  let notifications
  await client.query("BEGIN")
  try {
    if (!requestId) {
      const requestResult = await client.query(
        `
          INSERT INTO managed_profile_membership_requests (
            guardian_user_id, child_user_id, ministry_id
          ) VALUES ($1, $2, $3)
          RETURNING id
        `,
        [actor.id, childId, ministryId]
      )
      requestId = requestResult.rows[0].id
      await audit(client, actor.id, childId, "membership.requested", "ministry", ministryId, {
        requestId,
      })
    }
    notifications = await createReviewerNotifications(
      client,
      event,
      requestId,
      ministryId,
      childId,
      actor
    )
    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  }
  const delivered = await deliverReviewerNotifications(client, event, notifications)
  if (!delivered) {
    return jsonResponse(502, { message: "The request was saved, but leader emails could not be delivered" })
  }
  return jsonResponse(201, {
    success: true,
    message: `Membership request emailed to ${delivered} ${delivered === 1 ? "leader" : "leaders"}`,
  })
}

const requestMemberships = async (client, event, context, body) => {
  const ministryIds = Array.isArray(body.ministryIds)
    ? [...new Set(body.ministryIds.map(String).filter(Boolean))]
    : []
  if (!ministryIds.length) {
    return jsonResponse(400, { message: "Choose at least one ministry" })
  }
  if (ministryIds.length > 50) {
    return jsonResponse(400, { message: "Choose no more than 50 ministries" })
  }

  let submitted = 0
  for (const ministryId of ministryIds) {
    const response = await requestMembership(
      client,
      event,
      context.actor,
      { profileId: context.user.id, ministryId },
      true
    )
    if (response.statusCode < 200 || response.statusCode >= 300) return response
    submitted += 1
  }
  return jsonResponse(201, {
    success: true,
    message: `${submitted} ${submitted === 1 ? "ministry request" : "ministry requests"} submitted`,
  })
}

const startSeparation = async (client, event, actor, body) => {
  const childId = body.profileId?.toString()
  const email = normalizeEmail(body.email)
  if (!childId || !isValidEmail(email)) {
    return jsonResponse(400, { message: "Profile and a valid new email are required" })
  }
  const relationshipResult = await client.query(
    `
      SELECT mp.id, child.first_name
      FROM managed_profiles mp
      JOIN ministry_accounts child ON child.id = mp.child_user_id
      WHERE mp.guardian_user_id = $1
        AND mp.child_user_id = $2
        AND mp.status IN ('active', 'separation_pending')
      LIMIT 1
    `,
    [actor.id, childId]
  )
  if (!relationshipResult.rowCount) return jsonResponse(403, { message: "Profile access denied" })

  const emailOwner = await client.query(
    `SELECT 1 FROM ministry_accounts WHERE lower(btrim(email)) = $1 AND id <> $2 LIMIT 1`,
    [email, childId]
  )
  if (emailOwner.rowCount) return jsonResponse(409, { message: "That email is already in use" })

  const token = createInvitationToken()
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  const relationship = relationshipResult.rows[0]
  let separationId
  await client.query("BEGIN")
  try {
    await client.query(
      `UPDATE managed_profile_separations SET status = 'revoked', updated_at = now() WHERE child_user_id = $1 AND status = 'pending'`,
      [childId]
    )
    const result = await client.query(
      `
        INSERT INTO managed_profile_separations (
          managed_profile_id, child_user_id, new_email, token_hash, expires_at
        )
        VALUES ($1, $2, $3, $4, $5)
        RETURNING id
      `,
      [relationship.id, childId, email, hashInvitationToken(token), expiresAt]
    )
    separationId = result.rows[0].id
    await client.query(
      `UPDATE managed_profiles SET status = 'separation_pending', updated_at = now() WHERE child_user_id = $1 AND status = 'active'`,
      [childId]
    )
    await audit(client, actor.id, childId, "separation.started", "managed_profile_separation", separationId)
    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  }

  try {
    await sendProfileSeparationEmail({
      email,
      firstName: relationship.first_name,
      activationUrl: buildSeparationUrl(event, token),
    })
  } catch (error) {
    await client.query(
      `UPDATE managed_profile_separations SET status = 'revoked', updated_at = now() WHERE id = $1`,
      [separationId]
    )
    await client.query(
      `UPDATE managed_profiles SET status = 'active', updated_at = now() WHERE child_user_id = $1 AND status = 'separation_pending'`,
      [childId]
    )
    throw error
  }

  return jsonResponse(201, { success: true, message: "Activation email sent" })
}

const cancelSeparation = async (client, actor, body) => {
  const childId = body.profileId?.toString()
  if (!childId) {
    return jsonResponse(400, { message: "Profile is required" })
  }

  await client.query("BEGIN")
  try {
    const relationshipResult = await client.query(
      `
        SELECT id
        FROM managed_profiles
        WHERE guardian_user_id = $1
          AND child_user_id = $2
          AND status = 'separation_pending'
        LIMIT 1
        FOR UPDATE
      `,
      [actor.id, childId]
    )
    if (!relationshipResult.rowCount) {
      await client.query("ROLLBACK")
      return jsonResponse(409, {
        message: "There is no pending activation to cancel",
      })
    }

    const relationshipId = relationshipResult.rows[0].id
    await client.query(
      `
        UPDATE managed_profile_separations
        SET status = 'revoked', updated_at = now()
        WHERE child_user_id = $1
          AND status = 'pending'
      `,
      [childId]
    )
    await client.query(
      `
        UPDATE managed_profiles
        SET status = 'active', updated_at = now()
        WHERE child_user_id = $1
          AND status = 'separation_pending'
      `,
      [childId]
    )
    await audit(
      client,
      actor.id,
      childId,
      "separation.cancelled",
      "managed_profile",
      relationshipId
    )
    await client.query("COMMIT")
    return jsonResponse(200, {
      success: true,
      message: "Independent account activation cancelled",
    })
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  }
}

const handler = async (event, notifyAdmins) => {
  if (!["GET", "POST", "PATCH"].includes(event.httpMethod)) {
    return jsonResponse(405, { message: "Method not allowed" })
  }
  const connectionString = process.env.MINISTRY_DATABASE_URL
  const jwtSecret = process.env.JWT_SECRET_KEY
  if (!connectionString || !jwtSecret) return jsonResponse(500, { message: "Profiles are not configured" })

  let payload
  try {
    payload = getMinistryTokenPayload(event, jwtSecret)
  } catch (error) {
    return jsonResponse(401, { message: "Session expired" })
  }

  const client = new Client({ connectionString, ssl: { rejectUnauthorized: false } })
  try {
    await client.connect()
    const context = await getMinistryIdentityContext(client, payload)
    if (!context) return jsonResponse(401, { message: "Profile access expired" })
    if (event.httpMethod === "GET") return jsonResponse(200, await listProfiles(client, context))

    if (context.isEmailLinkSession) {
      return jsonResponse(403, {
        message: "Sign in with your username and password to manage family profiles or membership requests.",
      })
    }

    const body = parseBody(event)
    if (!body) return jsonResponse(400, { message: "Invalid request" })
    if (event.httpMethod === "PATCH" && body.action === "switch_profile") {
      const profileId = body.profileId?.toString() || context.actor.id
      const allowed = profileId === context.actor.id || (await client.query(
        `SELECT 1 FROM managed_profiles WHERE guardian_user_id = $1 AND child_user_id = $2 AND status IN ('active', 'separation_pending')`,
        [context.actor.id, profileId]
      )).rowCount
      if (!allowed) return jsonResponse(403, { message: "Profile access denied" })
      const targetResult = await client.query(
        `SELECT id, first_name, last_name, username, global_role, appearance_theme, status FROM ministry_accounts WHERE id = $1 AND status = 'active'`,
        [profileId]
      )
      if (!targetResult.rowCount) return jsonResponse(404, { message: "Profile not found" })
      await audit(client, context.actor.id, profileId, "profile.switched", "user", profileId)
      return jsonResponse(200, {
        success: true,
        token: createMinistryToken(context.actor, jwtSecret, {
          activeProfileUserId: profileId,
          sessionId: payload.sid,
          remembered: payload.remembered,
          expiresIn: Math.max(1, payload.exp - Math.floor(Date.now() / 1000)),
          authMethod: context.authMethod,
        }),
        activeProfile: {
          ...toPublicMinistryUser(targetResult.rows[0]),
          appearanceTheme: context.actor.appearance_theme || "light",
        },
      })
    }
    if (event.httpMethod === "POST" && body.action === "create_child") {
      const result = await createChild(client, context.actor, body)
      if (result.statusCode === 201) {
        await notifyAdmins?.().catch(() => console.error("Unable to notify admins of a new child profile request"))
      }
      return result
    }
    if (event.httpMethod === "POST" && body.action === "set_calendar_color") {
      return await updateCalendarColor(client, context.actor, body)
    }
    if (event.httpMethod === "POST" && body.action === "request_membership") {
      return await requestMembership(client, event, context.actor, body)
    }
    if (event.httpMethod === "POST" && body.action === "request_memberships") {
      return await requestMemberships(client, event, context, body)
    }
    if (event.httpMethod === "POST" && body.action === "invite_guardian") {
      return await inviteGuardian(client, event, context.actor, body)
    }
    if (event.httpMethod === "POST" && body.action === "unlink_guardian") {
      return await unlinkGuardian(client, context.actor, body)
    }
    if (event.httpMethod === "POST" && body.action === "leave_ministry") {
      return await leaveMinistry(client, context.actor, body)
    }
    if (event.httpMethod === "POST" && body.action === "remove_pending_child") {
      return await removePendingChild(client, context.actor, body)
    }
    if (event.httpMethod === "POST" && body.action === "start_separation") {
      return await startSeparation(client, event, context.actor, body)
    }
    if (event.httpMethod === "POST" && body.action === "cancel_separation") {
      return await cancelSeparation(client, context.actor, body)
    }
    return jsonResponse(400, { message: "Unknown profile action" })
  } catch (error) {
    console.error("Unable to manage family profiles:", error)
    if (error.code === "23505") return jsonResponse(409, { message: "This request already exists" })
    const publicMessages = new Set([
      "No ministry leaders with email addresses are available",
      "Profile activation email is not configured",
      "Guardian link email is not configured",
    ])
    return jsonResponse(500, {
      message: publicMessages.has(error.message)
        ? error.message
        : "Unable to update family profiles",
    })
  } finally {
    await client.end().catch(() => {})
  }
}

exports.handler = handler
exports.default = createGatsbyHandler(handler)
