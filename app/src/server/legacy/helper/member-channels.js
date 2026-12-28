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

// Count distinct delivery methods, regardless of the number of active devices.
const channelStatus = `
  SELECT id, email,
    (CASE WHEN notification_email_enabled AND email_connected THEN 1 ELSE 0 END +
     CASE WHEN notification_sms_enabled AND sms_connected AND sms_consented THEN 1 ELSE 0 END +
     CASE WHEN notification_push_enabled AND active_push_devices > 0 THEN 1 ELSE 0 END +
     CASE WHEN notification_telegram_enabled AND telegram_connected THEN 1 ELSE 0 END) AS method_count
  FROM (
    SELECT account.id, account.email, account.notification_email_enabled,
      account.notification_sms_enabled, account.notification_push_enabled,
      account.notification_telegram_enabled, ${connectionColumns}
    FROM ministry_accounts account
    WHERE ${independentAccount}
      AND NOT EXISTS (SELECT 1 FROM ministry_profile_suppressions s
        WHERE s.user_id=account.id AND s.reactivated_at IS NULL)
      AND (account.global_role IN ('owner','super_admin') OR account.is_volunteer_profile OR EXISTS (
        SELECT 1 FROM ministry_members mm JOIN ministries m ON m.id=mm.ministry_id
        WHERE mm.user_id=account.id AND mm.status='active' AND m.status='active'))
  ) methods`
module.exports.channelStatus = channelStatus
