const phone = value => {
  const digits = `regexp_replace(${value}, '[^0-9]', '', 'g')`
  return `(CASE WHEN length(${digits}) = 11 AND left(${digits}, 1) = '1'
    THEN right(${digits}, 10) ELSE ${digits} END)`
}


// Registration connects email. Sending a test is optional and records delivery history only.
const emailConnected = alias => `COALESCE(btrim(${alias}.email), '') <> ''`

const connectionColumns = `
  ${emailConnected("account")} AS email_connected,
  ${phone("COALESCE(NULLIF(account.phone, ''), account.telephone)")} =
    ${phone("account.notification_sms_connected_value")} AND
    ${phone("account.notification_sms_connected_value")} <> '' AS sms_connected,
  account.sms_transactional_consent_at IS NOT NULL AS sms_consented,
  EXISTS (
    SELECT 1
    FROM telegram_connections telegram
    WHERE telegram.account_user_id = account.id
      AND telegram.status = 'active'
  ) AS telegram_connected,
  (
    SELECT count(*)::INT
    FROM push_subscriptions subscription
    WHERE subscription.account_user_id = account.id
      AND subscription.status = 'active'
  ) AS active_push_devices
`

const independentAccount = `account.status = 'active' AND NOT EXISTS (
  SELECT 1 FROM managed_profiles mp WHERE mp.child_user_id = account.id
    AND mp.status IN ('active', 'separation_pending')
)`

function connected(row, channel) {
  if (channel === "push") return Number(row.active_push_devices) > 0
  if (channel === "sms") return Boolean(row.sms_connected && row.sms_consented)
  if (channel === "telegram") return Boolean(row.telegram_connected)
  return channel === "email" && Boolean(row.email_connected)
}

module.exports = { emailConnected, connectionColumns, independentAccount, connected }
