import { getPool } from "../database"
import { sendTelegramMessage } from "./telegram"
import { getNotificationTestMode } from "./test-mode"

type AccessRequestDetails = {
  firstName: string
  lastName: string
  ministryId?: string | null
  ministryName?: string
}

export const notifyAdminsOfAccessRequest = async (details?: AccessRequestDetails) => {
  if (process.env.VERCEL_ENV !== "production" &&
      process.env.ALLOW_PREVIEW_DELIVERY !== "true") return
  const testMode = await getNotificationTestMode()
  const genericMessage = "A new Ministry app access request is ready to review."
  let message = genericMessage
  if (testMode.enabled) {
    message = `Test notification. ${genericMessage}`
  } else if (details) {
    const name = `${details.firstName} ${details.lastName}`.replace(/\s+/g, " ").trim()
    const ministry = details.ministryName?.replace(/\s+/g, " ").trim()
    message = ministry
      ? `${name} is requesting access to ${ministry}.`
      : `${name} is requesting access.`
  }
  const recipients = await getPool().query(
    `SELECT DISTINCT connection.chat_id
     FROM telegram_connections connection
     JOIN ministry_accounts account ON account.id = connection.account_user_id
     WHERE connection.status = 'active' AND account.status = 'active'
       AND (
         account.global_role IN ('owner', 'super_admin')
         OR EXISTS (
           SELECT 1 FROM ministry_members membership
           JOIN ministries ministry ON ministry.id = membership.ministry_id
           WHERE membership.user_id = account.id
             AND membership.ministry_id = $2::UUID
             AND membership.status = 'active'
             AND membership.level IN ('owner', 'admin')
             AND ministry.status = 'active'
         )
       )
       AND account.notification_telegram_enabled = true
       AND ($1::UUID IS NULL OR account.id = $1)`,
    [testMode.targetUserId, details?.ministryId ?? null],
  )
  const deliveries = await Promise.allSettled(recipients.rows.map(({ chat_id }) =>
    sendTelegramMessage(
      chat_id,
      message,
      "https://ministry.mylatinmass.com/?section=members",
    ),
  ))
  if (deliveries.some((delivery) => delivery.status === "rejected")) {
    console.error("Telegram could not deliver one or more access request notifications")
  }
}
