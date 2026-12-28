const { ageMessage, checkPhone, conflict } = require("./helper/registration-rules")
const { Client } = require("pg")
const { hashPassword } = require("./passwords")
const { createGatsbyHandler } = require("./helper/gatsby-function-adapter")
const {
  normalizeUsername,
} = require("./helper/ministry-auth")
const {
  getInvitationByToken: getPrivateInvitation,
  hashInvitationToken,
  getInvitationMinistries,
  isValidEmail,
  toPublicInvitation,
} = require("./helper/ministry-invitations")
const {
  queueKlaviyoProfileSync,
} = require("./helper/klaviyo-profile-sync")
const {
  restoreMinistryLeaveAssignments,
} = require("./helper/ministry-leave-assignments")

const { loadLinkResponse, respondToLink } = require("./helper/shared-ministry-invites")

const getInvitationByToken = (client, token, options) =>
  token.startsWith("shared.")
    ? loadLinkResponse(client, hashInvitationToken(token), options?.forUpdate)
    : getPrivateInvitation(client, token, options)

const invitationMinistries = (client, invitation) => invitation.code
  ? [{ id: invitation.ministry_id, name: invitation.ministry_name }]
  : getInvitationMinistries(client, invitation.id)

const responseTable = invitation => invitation.code ? "ministry_link_responses" : "ministry_invitations"

const jsonResponse = (statusCode, body) => ({
  statusCode,
  headers: {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  },
  body: JSON.stringify(body),
})

const parseBody = (event) => {
  try {
    return JSON.parse(event.body || "{}")
  } catch (error) {
    return null
  }
}

const usernameError = (username) => {
  if (username.length < 4) return "Username must be at least 4 characters"
  if (username.length > 40) return "Username must be 40 characters or fewer"
  if (username.includes("@") || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username)) {
    return "Emails cannot be used as usernames. Try a simpler username, such as john.smith"
  }
  if (/\s/.test(username)) {
    return "Usernames cannot contain spaces. Try john.smith, john_smith, or john-smith"
  }
  if (!/^[a-z0-9._-]+$/.test(username)) {
    return "Use a simpler username with only letters, numbers, periods, underscores, or hyphens"
  }
  return ""
}

const isUsernameAvailable = async (client, username, excludedUserId = null) => {
  const result = await client.query(
    `
      SELECT 1
      FROM ministry_accounts
      WHERE lower(username) = $1
        AND ($2::UUID IS NULL OR id <> $2)
      LIMIT 1
    `,
    [username, excludedUserId]
  )
  return result.rowCount === 0
}

const loadInvitationResponse = async (client, token) => {
  const invitation = await getInvitationByToken(client, token)
  if (!invitation) return jsonResponse(404, { message: "Invitation not found" })
  const ministries = await invitationMinistries(client, invitation)
  return jsonResponse(200, {
    invitation: toPublicInvitation(invitation, ministries),
  })
}

const checkUsername = async (client, token, body) => {
  const invitation = await getInvitationByToken(client, token)
  if (!invitation) return jsonResponse(404, { message: "Invitation not found" })
  if (invitation.status !== "pending") {
    return jsonResponse(409, { message: "This invitation has already been answered" })
  }
  if (new Date(invitation.expires_at).getTime() <= Date.now()) {
    return jsonResponse(410, { message: "This invitation has expired" })
  }

  const username = normalizeUsername(body.username)
  const validationMessage = usernameError(username)
  if (validationMessage) {
    return jsonResponse(200, { available: false, message: validationMessage })
  }

  const available = await isUsernameAvailable(
    client,
    username,
    invitation.invited_user_id
  )
  return jsonResponse(200, {
    available,
    message: available ? "Username is available" : "Username is already in use",
  })
}

const declineInvitation = async (client, token) => {
  await client.query("BEGIN")
  try {
    const invitation = await getInvitationByToken(client, token, {
      forUpdate: true,
    })
    if (!invitation) {
      await client.query("ROLLBACK")
      return jsonResponse(404, { message: "Invitation not found" })
    }
    if (invitation.status !== "pending") {
      await client.query("ROLLBACK")
      return jsonResponse(409, {
        message: "This invitation has already been answered",
        status: invitation.status,
      })
    }
    if (new Date(invitation.expires_at).getTime() <= Date.now()) {
      await client.query(
        `UPDATE ${responseTable(invitation)} SET status = 'expired', responded_at = now(), updated_at = now() WHERE id = $1`,
        [invitation.id]
      )
      await client.query("COMMIT")
      return jsonResponse(410, { message: "This invitation has expired" })
    }

    await client.query(
      `UPDATE ${responseTable(invitation)} SET status = 'declined', responded_at = now(), updated_at = now() WHERE id = $1`,
      [invitation.id]
    )
    await client.query("COMMIT")
    return jsonResponse(200, {
      success: true,
      status: "declined",
      message: "The invitation has been declined",
    })
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  }
}

const validateAccountFields = (body) => {
  const username = normalizeUsername(body.username)
  const firstName = body.firstName?.toString().trim() || ""
  const lastName = body.lastName?.toString().trim() || ""
  const phone = body.phone?.toString().trim() || ""
  const password = body.password?.toString() || ""
  const validationMessage = usernameError(username)

  if (validationMessage) return { error: validationMessage, field: "username" }
  if (!firstName) return { error: "First name is required", field: "firstName" }
  if (!lastName) return { error: "Last name is required", field: "lastName" }
  if (!phone) return { error: "Phone is required", field: "phone" }
  if (!password) return { error: "Password is required", field: "password" }
  if (password.length < 8) {
    return { error: "Password must be at least 8 characters", field: "password" }
  }

  return { username, firstName, lastName, phone, password }
}

const acceptInvitation = async (client, token, body, jwtSecret, onMembershipAccepted, headers) => {
  const initialInvitation = await getInvitationByToken(client, token)
  if (!initialInvitation) return jsonResponse(404, { message: "Invitation not found" })
  if (initialInvitation.status !== "pending") {
    return jsonResponse(409, {
      message: "This invitation has already been answered",
      status: initialInvitation.status,
    })
  }

  let accountFields = null
  let passwordHash = null
  if (initialInvitation.account_required) {
    if (initialInvitation.minor_approved === true ? body.minorApprovalConfirmed !== true : body.ageConfirmed !== true)
      return jsonResponse(400, { message: initialInvitation.minor_approved ? "Confirm your prior approval." : ageMessage })
    accountFields = validateAccountFields(body)
    if (accountFields.error) {
      return jsonResponse(400, {
        message: accountFields.error,
        field: accountFields.field,
      })
    }
    passwordHash = await hashPassword(accountFields.password)
  }

  await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE")
  try {
    const invitation = await getInvitationByToken(client, token, {
      forUpdate: true,
    })
    if (!invitation) {
      await client.query("ROLLBACK")
      return jsonResponse(404, { message: "Invitation not found" })
    }
    if (invitation.status !== "pending") {
      await client.query("ROLLBACK")
      return jsonResponse(409, {
        message: "This invitation has already been answered",
        status: invitation.status,
      })
    }
    if (new Date(invitation.expires_at).getTime() <= Date.now()) {
      await client.query(
        `UPDATE ${responseTable(invitation)} SET status = 'expired', responded_at = now(), updated_at = now() WHERE id = $1`,
        [invitation.id]
      )
      await client.query("COMMIT")
      return jsonResponse(410, { message: "This invitation has expired" })
    }

    // Shared responses lock the active ministry link in loadLinkResponse.
    // Private invitations also require the original sender to still be an admin.
    const ministries = await invitationMinistries(client, invitation)
    const authorized = invitation.code ? null : await client.query(
      `SELECT m.id FROM ministries m
       JOIN ministry_accounts sender ON sender.id = $1 AND sender.status = 'active'
       WHERE m.id = ANY($2::UUID[]) AND m.status = 'active'
         AND (sender.global_role IN ('owner', 'super_admin') OR EXISTS (
           SELECT 1 FROM ministry_members membership
           WHERE membership.user_id = sender.id AND membership.ministry_id = m.id
             AND membership.status = 'active' AND membership.level IN ('owner', 'admin')
         ))`,
      [invitation.requested_by, ministries.map(item => item.id)]
    )
    if (!ministries.length || (authorized && authorized.rowCount !== ministries.length)) {
      await client.query("ROLLBACK")
      return jsonResponse(403, { message: "This invitation is no longer authorized. Ask a ministry admin for a new invitation." })
    }

    let userId = invitation.invited_user_id
    let user

    if (!userId) {
      const matchingUserResult = await client.query(
        `
          SELECT id, first_name, last_name, username, password_hash, global_role, status
          FROM ministry_accounts
          WHERE lower(btrim(email)) = $1
          ORDER BY
            CASE WHEN status = 'active' THEN 0 ELSE 1 END,
            CASE WHEN username IS NOT NULL AND password_hash IS NOT NULL THEN 0 ELSE 1 END,
            created_at
          LIMIT 1
        `,
        [invitation.email]
      )
      user = matchingUserResult.rows[0] || null
      userId = user?.id || null
    } else {
      const userResult = await client.query(
        `
          SELECT id, first_name, last_name, username, password_hash, global_role, status
          FROM ministry_accounts WHERE id = $1 LIMIT 1
        `,
        [userId]
      )
      user = userResult.rows[0] || null
    }

    if (invitation.code && userId && !invitation.invited_user_id) {
      await client.query("ROLLBACK")
      return jsonResponse(409, { message: "This email now has an account. Reopen the ministry link and sign in." })
    }
    if (invitation.code && userId) {
      const blocked = await client.query(
        `SELECT 1 FROM ministry_accounts a WHERE a.id=$1 AND (
          lower(trim(a.email)) IS DISTINCT FROM $2 OR a.status <> 'active'
          OR EXISTS (SELECT 1 FROM managed_profiles WHERE child_user_id=a.id AND status IN ('active','separation_pending'))
          OR EXISTS (SELECT 1 FROM ministry_profile_suppressions WHERE user_id=a.id AND reactivated_at IS NULL)
        )`, [userId, invitation.email])
      if (blocked.rowCount || !user || !user.username || !user.password_hash) {
        await client.query("ROLLBACK")
        return jsonResponse(403, { message: "Please contact an administrator about this profile." })
      }
    }
    const needsAccount = !user || !user.username || !user.password_hash
    if (needsAccount && !accountFields) {
      await client.query("ROLLBACK")
      return jsonResponse(409, {
        message: "Account details are required to accept this invitation",
        accountRequired: true,
      })
    }

    if (needsAccount && !isValidEmail(invitation.email || "")) {
      await client.query("ROLLBACK")
      return jsonResponse(400, { message: "A valid invitation email is required to register." })
    }
    if (needsAccount) {
      const issue = await checkPhone(client, accountFields.phone, userId)
      if (issue) {
        await client.query("ROLLBACK")
        return jsonResponse(issue.status, { message: issue.message, field: "phone" })
      }
      const available = await isUsernameAvailable(client, accountFields.username, userId)
      if (!available) {
        await client.query("ROLLBACK")
        return jsonResponse(409, {
          message: "Username is already in use",
          field: "username",
        })
      }

      if (userId) {
        const updatedUser = await client.query(
          `
            UPDATE ministry_accounts
            SET
              first_name = $1,
              last_name = $2,
              phone = $3,
              telephone = $3,
              username = $4,
              password_hash = $5,
              notification_email_enabled = true,
              updated_at = now()
            WHERE id = $6 AND status = 'active'
            RETURNING id, first_name, last_name, username, global_role, status
          `,
          [
            accountFields.firstName,
            accountFields.lastName,
            accountFields.phone,
            accountFields.username,
            passwordHash,
            userId,
          ]
        )
        if (!updatedUser.rowCount) {
          await client.query("ROLLBACK")
          return jsonResponse(403, { message: "This account is inactive" })
        }
        user = updatedUser.rows[0]
      } else {
        const insertedUser = await client.query(
          `
            INSERT INTO ministry_accounts (
              first_name, last_name, email, phone, telephone,
              username, password_hash, global_role, status,
              notification_email_enabled,
              notification_reminders_enabled,
              notification_schedule_changes_enabled,
              notification_announcements_enabled,
              notification_volunteer_opportunities_enabled
            )
            VALUES (
              $1, $2, $3, $4, $4, $5, $6, 'regular', 'active',
              true, true, true, true, true
            )
            RETURNING id, first_name, last_name, username, global_role, status
          `,
          [
            accountFields.firstName,
            accountFields.lastName,
            invitation.email,
            accountFields.phone,
            accountFields.username,
            passwordHash,
          ]
        )
        user = insertedUser.rows[0]
        userId = user.id
      }
    } else if (user.status !== "active") {
      await client.query("ROLLBACK")
      return jsonResponse(403, { message: "This account is inactive" })
    }

    const reactivatedSuppression = await client.query(
      `
        UPDATE ministry_profile_suppressions
        SET reactivated_by = $1,
            reactivated_at = now()
        WHERE user_id = $1
          AND reactivated_at IS NULL
        RETURNING id, suppressed_at, suppressed_by, reactivated_at
      `,
      [userId]
    )

    for (const ministry of ministries) {
      await client.query(
        `
          INSERT INTO ministry_members (
            ministry_id, user_id, level, status, can_serve, joined_at, updated_at
          )
          VALUES ($1, $2, 'member', 'active', true, now(), now())
          ON CONFLICT (ministry_id, user_id)
          DO UPDATE SET
            level = 'member',
            status = 'active',
            can_serve = true,
            joined_at = now(),
            updated_at = now()
          WHERE ministry_members.status <> 'active'
        `,
        [ministry.id, userId]
      )
      await restoreMinistryLeaveAssignments(client, userId, ministry.id)
      await client.query(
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
        [ministry.id, userId, userId]
      )
    }

    await client.query(
      `
        UPDATE ${responseTable(invitation)}
        SET
          invited_user_id = $1,
          status = 'accepted',
          responded_at = now(),
          updated_at = now()
        WHERE id = $2
      `,
      [userId, invitation.id]
    )
    // A verified acceptance supersedes only the same person's request for this ministry.
    await client.query(
      `UPDATE ministry_access_requests SET status='approved', reviewed_by=$1,
        assigned_ministry_id=source_ministry_id, reviewed_at=now(), updated_at=now()
       WHERE status='pending' AND lower(trim(email))=$2 AND source_ministry_id=ANY($3::UUID[])`,
      [invitation.requested_by || userId, invitation.email, ministries.map(m => m.id)])
    await queueKlaviyoProfileSync(client, userId)

    if (reactivatedSuppression.rowCount) {
      await client.query(
        `
          INSERT INTO ministry_audit_log (
            actor_user_id,
            active_profile_user_id,
            action,
            entity_type,
            entity_id,
            before_data,
            after_data
          )
          VALUES (
            $1, $1, 'ministry_profile.reactivated', 'user', $1,
            $2::JSONB, $3::JSONB
          )
        `,
        [
          userId,
          JSON.stringify({
            status: "suppressed",
            suppression: reactivatedSuppression.rows[0],
          }),
          JSON.stringify({
            status: "active",
            ministryIds: ministries.map((ministry) => ministry.id),
          }),
        ]
      )
    }
    await client.query("COMMIT")

    try {
      await onMembershipAccepted?.(userId)
    } catch (error) {
      console.error("Membership activated but attendance notifications could not be processed:", error)
    }

    return jsonResponse(200, {
      success: true,
      status: "accepted",
      message: `Welcome! You joined ${ministries.length} ${
        ministries.length === 1 ? "ministry" : "ministries"
      }`,
      ...(needsAccount ? {
        token: (await require("./helper/device-session").issueSession(client, user, headers, false)).token,
      } : {}),
    })
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    if (error.code === "23505") {
      return jsonResponse(409, conflict(error))
    }
    throw error
  }
}

const handler = async (event, onMembershipAccepted) => {
  if (!["GET", "POST"].includes(event.httpMethod)) {
    return jsonResponse(405, { message: "Method not allowed" })
  }
  const connectionString = process.env.MINISTRY_DATABASE_URL
  const jwtSecret = process.env.JWT_SECRET_KEY
  if (!connectionString || !jwtSecret) {
    return jsonResponse(500, { message: "Ministry invitations are not configured" })
  }

  const body = event.httpMethod === "POST" ? parseBody(event) : null
  if (event.httpMethod === "POST" && !body) {
    return jsonResponse(400, { message: "Invalid request" })
  }
  const token =
    event.httpMethod === "GET"
      ? event.queryStringParameters?.token?.toString()
      : body.token?.toString()
  const shared = ["link_inspect", "link_email", "link_accept", "link_decline"].includes(body?.action)
  if (!shared && !token) return jsonResponse(400, { message: "Invitation token is required" })

  const client = new Client({
    connectionString,
    ssl: { rejectUnauthorized: false },
  })
  try {
    await client.connect()
    if (shared) {
      return await respondToLink(client, event, body, jsonResponse, personalToken =>
        body.action === "link_decline"
          ? declineInvitation(client, personalToken)
          : acceptInvitation(client, personalToken, {}, jwtSecret, onMembershipAccepted, event.headers))
    }
    if (event.httpMethod === "GET") {
      return await loadInvitationResponse(client, token)
    }
    if (body.action === "inspect") {
      return await loadInvitationResponse(client, token)
    }
    if (body.action === "check_username") {
      return await checkUsername(client, token, body)
    }
    if (body.action === "decline") {
      return await declineInvitation(client, token)
    }
    if (body.action === "accept") {
      return await acceptInvitation(client, token, body, jwtSecret, onMembershipAccepted, event.headers)
    }
    return jsonResponse(400, { message: "Choose accept or decline" })
  } catch (error) {
    console.error("Unable to answer ministry invitation:", error)
    return jsonResponse(500, { message: "Unable to answer this invitation" })
  } finally {
    await client.end().catch(() => {})
  }
}

exports.handler = handler
exports.default = createGatsbyHandler(handler)
