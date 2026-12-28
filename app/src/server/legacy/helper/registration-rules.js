const ageMessage = "Confirm that you are 18 or older. If you are under 18, ask a parent to add you or contact an administrator for prior approval."

// Match the database index and the SMS connection comparison.
const phoneDigits = value => String(value || "").replace(/\D/g, "").replace(/^1(?=\d{10}$)/, "")

async function checkPhone(client, phone, accountId = null) {
  if (!phone) return
  const digits = phoneDigits(phone)
  if (!/^\+?[0-9 ().-]+$/.test(phone) || digits.length < 7 || digits.length > 15)
    return { status: 400, message: "Enter a valid phone number." }
  const result = await client.query(
    `SELECT 1 FROM ministry_accounts
     WHERE ($1::UUID IS NULL OR id <> $1)
       AND regexp_replace(COALESCE(NULLIF(trim(phone), ''), telephone), '[^0-9]', '', 'g')
         IN ($2, $3) LIMIT 1`,
    [accountId, digits, digits.length === 10 ? "1" + digits : digits])
  if (result.rowCount) return { status: 409, message: "That phone number is already in use." }
}

function conflict(error) {
  if (error.constraint === "ministry_accounts_phone_key")
    return { message: "That phone number is already in use.", field: "phone" }
  if (error.constraint === "ministry_accounts_email_key")
    return { message: "That email address is already in use." }
  return { message: "Username is already in use", field: "username" }
}

module.exports = { ageMessage, checkPhone, conflict, phoneDigits }
