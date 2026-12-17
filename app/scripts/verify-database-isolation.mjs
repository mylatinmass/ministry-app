import pg from "pg"

const { Client } = pg
const connectionString = process.env.MINISTRY_DATABASE_URL

if (!connectionString) {
  throw new Error("MINISTRY_DATABASE_URL is required")
}

const client = new Client({
  connectionString,
  ssl: { rejectUnauthorized: false },
})

await client.connect()
try {
  // Migrations can run as the table owner. Check access with the app's privileges.
  await client.query("SET ROLE ministry_app")
  const role = await client.query("SELECT current_user AS name")
  if (role.rows[0]?.name !== "ministry_app") throw new Error("Unexpected database role")
  const result = await client.query(
    `
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name = ANY($1)
    `,
    [["ministry_accounts", "users"]],
  )
  const visibleTables = new Set(result.rows.map((row) => row.table_name))
  if (visibleTables.has("users")) {
    throw new Error(
      "Isolation verification failed: the Ministry database role can see the parish users table.",
    )
  }
  if (!visibleTables.has("ministry_accounts")) {
    throw new Error(
      "Isolation verification failed: ministry_accounts is missing.",
    )
  }
  await client.query("BEGIN")
  try {
    await client.query("SELECT * FROM event_recurring_series LIMIT 0 FOR UPDATE")
    await client.query(`
      INSERT INTO event_recurring_series (id, created_by, event_input, next_ordinal, extend_at)
      SELECT gen_random_uuid(), id, '{}'::JSONB, 0, now() FROM ministry_accounts WHERE false
    `)
    await client.query("UPDATE event_recurring_series SET stopped_at = now() WHERE false")
  } finally {
    await client.query("ROLLBACK")
  }
  console.log(
    "Verified: ministry_app can access recurring series and ministry_accounts and cannot see the parish users table.",
  )
} finally {
  await client.end()
}
