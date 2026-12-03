import { getPool } from "../database"
import { sendTelegramMessage } from "./telegram"
import { getNotificationTestMode } from "./test-mode"

export const notifyAdminsOfAccessRequest = async () => {
  if (process.env.VERCEL_ENV !== "production" &&
      process.env.ALLOW_PREVIEW_DELIVERY !== "true") return
  const testMode = await getNotificationTestMode()
  const recipients = await getPool().query(
    `SELECT DISTINCT connection.chat_id
     FROM telegram_connections connection
     JOIN ministry_accounts account ON account.id = connection.account_user_id
     WHERE connection.status = 'active' AND account.status = 'active'
       AND account.global_role IN ('owner', 'super_admin')
       AND account.notification_telegram_enabled = true
       AND ($1::UUID IS NULL OR account.id = $1)`,
    [testMode.targetUserId],
  )
  const deliveries = await Promise.allSettled(recipients.rows.map(({ chat_id }) =>
    sendTelegramMessage(
      chat_id,
      testMode.enabled
        ? "Test notification. A new Ministry app access request is ready to review."
        : "A new Ministry app access request is ready to review.",
      "https://ministry.mylatinmass.com/?section=members",
    ),
  ))
  if (deliveries.some((delivery) => delivery.status === "rejected")) {
    console.error("Telegram could not deliver one or more access request notifications")
  }
}
