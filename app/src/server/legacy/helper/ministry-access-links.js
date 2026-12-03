const { randomBytes } = require("crypto")

const normalizeAccessCode = (value) =>
  typeof value === "string" ? value.trim().toLowerCase() : ""

const isAccessCode = (value) => /^[a-z0-9][a-z0-9-]{0,89}$/.test(value)

const findMinistryAccessLink = async (client, code) => {
  const result = await client.query(
    `SELECT ministry.id, ministry.name
     FROM ministry_access_links link
     JOIN ministries ministry ON ministry.id = link.ministry_id
     WHERE link.code = $1 AND link.retired_at IS NULL AND ministry.status = 'active'`,
    [code],
  )
  return result.rows[0]
}

const createDefaultAccessLink = async (client, ministryId, slug) => {
  let code = slug
  while (true) {
    const result = await client.query(
      `INSERT INTO ministry_access_links (code, ministry_id)
       VALUES ($1, $2) ON CONFLICT (code) DO NOTHING RETURNING code`,
      [code, ministryId],
    )
    if (result.rowCount) return
    code = `${slug.slice(0, 76)}-${randomBytes(6).toString("hex")}`
  }
}

module.exports = { normalizeAccessCode, isAccessCode, findMinistryAccessLink, createDefaultAccessLink }
