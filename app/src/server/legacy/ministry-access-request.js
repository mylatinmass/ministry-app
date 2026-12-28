const { ageMessage, checkPhone } = require("./helper/registration-rules")
const { Client } = require("pg")
const { createGatsbyHandler } = require("./helper/gatsby-function-adapter")
const { isValidEmail, normalizeEmail } = require("./helper/ministry-invitations")

const { normalizeAccessCode, isAccessCode, findMinistryAccessLink } = require("./helper/ministry-access-links")

const invalidLink = "This ministry invite link is no longer available. Ask the ministry for its current link."

const genericMessage =
  "Your request has been received. We’ll email you after an administrator reviews it."

const jsonResponse = (statusCode, body) => ({
  statusCode,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify(body),
})

const cleanText = (value, maximum) =>
  typeof value === "string" ? value.trim().slice(0, maximum) : ""

const handler = async (event, notifyAdmins) => {
  if (!["GET", "POST"].includes(event.httpMethod)) {
    return jsonResponse(405, { message: "Method not allowed" })
  }

  const isLookup = event.httpMethod === "GET"
  const lookupCode = event.queryStringParameters?.ministry
  if (isLookup && lookupCode == null) {
    return jsonResponse(200, { ministryName: null })
  }
  let body
  try {
    body = isLookup ? { ministryCode: lookupCode } : JSON.parse(event.body || "{}")
  } catch {
    return jsonResponse(400, { message: "Invalid request" })
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(400, { message: "Invalid request" })
  }

  // Quietly accept bot-filled submissions without saving them.
  if (cleanText(body.website, 200)) {
    return jsonResponse(200, { success: true, message: genericMessage })
  }

  const providedCode = body.ministryCode != null
  const ministryCode = normalizeAccessCode(body.ministryCode)
  if (providedCode && !isAccessCode(ministryCode)) {
    return jsonResponse(404, { message: invalidLink })
  }

  if (providedCode && !isLookup) {
    return jsonResponse(409, { message: "This link is an invitation. Refresh the page to join directly." })
  }

  const firstName = cleanText(body.firstName, 100)
  const lastName = cleanText(body.lastName, 100)
  const email = normalizeEmail(body.email)
  const phone = cleanText(body.phone, 50) || null
  const message = cleanText(body.message, 2000) || null
  const eventId = typeof body.eventId === "string" &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(body.eventId)
    ? body.eventId : null

  if (!isLookup && body.ageConfirmed !== true) return jsonResponse(400, { message: ageMessage })
  if (!isLookup && (!firstName || !lastName || !isValidEmail(email))) {
    return jsonResponse(400, {
      message: "Enter your first name, last name, and a valid email address.",
    })
  }

  const connectionString = process.env.MINISTRY_DATABASE_URL
  if (!connectionString) {
    return jsonResponse(500, { message: "Access requests are not configured" })
  }

  const client = new Client({
    connectionString,
    ssl: { rejectUnauthorized: false },
  })

  try {
    await client.connect()

    const ministry = providedCode ? await findMinistryAccessLink(client, ministryCode) : null
    if (providedCode && !ministry) return jsonResponse(404, { message: invalidLink })
    if (isLookup) return jsonResponse(200, { ministryName: ministry.name })
    const ministryId = ministry?.id || null

    const issue = await checkPhone(client, phone)
    if (issue && issue.status === 400) return jsonResponse(400, { message: issue.message })
    if (issue) {
      const owner = await client.query("SELECT id FROM ministry_accounts WHERE lower(btrim(email))=$1", [email])
      if (!owner.rowCount || await checkPhone(client, phone, owner.rows[0].id))
        return jsonResponse(409, { message: "Please use your own contact details or sign in to an existing account." })
    }
    const eligibleAccount = await client.query(
      `
        SELECT 1
        FROM ministry_accounts user_account
        WHERE lower(btrim(user_account.email)) = $1
          AND user_account.status = 'active'
          AND (
            ($2::UUID IS NULL AND user_account.global_role IN ('owner', 'super_admin'))
            OR EXISTS (
              SELECT 1
              FROM ministry_members membership
              JOIN ministries ministry ON ministry.id = membership.ministry_id
              WHERE membership.user_id = user_account.id
                AND membership.status = 'active'
                AND ministry.status = 'active'
                AND ($2::UUID IS NULL OR ministry.id = $2)
            )
          )
        LIMIT 1
      `,
      [email, ministryId]
    )

    if (eligibleAccount.rowCount) {
      return jsonResponse(200, { success: true, message: genericMessage })
    }

    const recent = await client.query(
      `
        SELECT 1
        FROM ministry_access_requests
        WHERE lower(email) = $1
          AND source_ministry_id IS NOT DISTINCT FROM $2::UUID
          AND (status = 'pending' OR (status <> 'declined' AND created_at > now() - INTERVAL '24 hours'))
        LIMIT 1
      `,
      [email, ministryId]
    )
    if (recent.rowCount) {
      return jsonResponse(200, { success: true, message: genericMessage })
    }

    const inserted = await client.query(
      `
        INSERT INTO ministry_access_requests (
          first_name, last_name, email, phone, message, source_event_id, source_ministry_id
        )
        SELECT $1, $2, $3, $4, $5,
          (SELECT id FROM events WHERE id = $6
            AND status = 'published' AND COALESCE(visibility, 'public') <> 'private'),
          $7::UUID
        WHERE $7::UUID IS NULL OR EXISTS (
          SELECT 1 FROM ministry_access_links link
          JOIN ministries ministry ON ministry.id = link.ministry_id
          WHERE link.code = $8 AND link.ministry_id = $7
            AND link.retired_at IS NULL AND ministry.status = 'active'
        )
        RETURNING id
      `,
      [firstName, lastName, email, phone, message, ministryId ? null : eventId,
        ministryId, ministryCode || null]
    )
    if (!inserted.rowCount) return jsonResponse(404, { message: invalidLink })

    await notifyAdmins?.({ firstName, lastName, ministryId, ministryName: ministry?.name })
      .catch(() => console.error("Unable to notify admins of a new access request"))
    return jsonResponse(201, { success: true, message: genericMessage })
  } catch (error) {
    if (error.code === "23505") {
      return jsonResponse(200, { success: true, message: genericMessage })
    }
    console.error("Unable to create ministry access request:", error)
    return jsonResponse(500, { message: "Unable to submit your request" })
  } finally {
    await client.end().catch(() => {})
  }
}

exports.handler = handler
exports.default = createGatsbyHandler(handler)
