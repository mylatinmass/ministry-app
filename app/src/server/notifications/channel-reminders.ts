import { randomUUID } from "node:crypto"
import type { Pool } from "pg"
import { getPool } from "../database"
import { getLegacyAuth } from "../legacy-auth"
import { getNotificationTestMode } from "./test-mode"
import { sendReliableEmail } from "./delivery"

export async function deliverChannelReminders(pool: Pool, statusSql: string, limit: number, send: typeof sendReliableEmail) {
  const summary = { sent: 0, failed: 0 }
  const due = await pool.query(`
    SELECT a.id FROM (${statusSql}) a
    LEFT JOIN ministry_channel_reminders r ON r.account_id=a.id
    WHERE a.method_count<2 AND nullif(trim(a.email),'') IS NOT NULL
      AND (r.next_attempt_at IS NULL OR r.next_attempt_at<=now())
    ORDER BY r.next_attempt_at NULLS FIRST, a.id LIMIT $1`, [limit])
  for (const { id } of due.rows) {
    const claim = randomUUID()
    // Reserve each account once across overlapping scheduler invocations.
    const reserved = await pool.query(`
      INSERT INTO ministry_channel_reminders(account_id,next_attempt_at,claim_id)
      VALUES ($1,now()+interval '48 hours',$2)
      ON CONFLICT (account_id) DO UPDATE SET next_attempt_at=excluded.next_attempt_at,claim_id=excluded.claim_id
      WHERE ministry_channel_reminders.next_attempt_at<=now() RETURNING account_id`, [id,claim])
    if (!reserved.rowCount) continue
    const account = (await pool.query(`SELECT email FROM (${statusSql}) a WHERE id=$1 AND method_count<2`, [id])).rows[0]
    if (!account?.email?.trim()) {
      await pool.query("UPDATE ministry_channel_reminders SET next_attempt_at=now(),claim_id=NULL WHERE account_id=$1 AND claim_id=$2",[id,claim])
      continue
    }
    const attempts = await send({
      to: account.email.trim(),
      subject: "Set up a second way to receive Ministry updates",
      text: [
        "Please connect and enable two ways to receive schedule changes and reminders.",
        "Open Ministries and follow the setup prompt. Choose email, push notifications, Telegram or text messages. Text messages require your consent.",
        "https://ministry.mylatinmass.com/",
        "We’ll remind you every 48 hours until two methods are active.",
      ].join("\n\n"),
    }).catch(() => [])
    const sent = attempts.some(a => a.status === "sent")
    await pool.query(`UPDATE ministry_channel_reminders SET claim_id=NULL,
      last_sent_at=CASE WHEN $3 THEN now() ELSE last_sent_at END,
      last_failure_at=CASE WHEN $3 THEN NULL ELSE now() END,
      next_attempt_at=now()+CASE WHEN $3 THEN interval '48 hours' ELSE interval '1 hour' END
      WHERE account_id=$1 AND claim_id=$2`, [id, claim, sent])
    summary[sent ? "sent" : "failed"]++
  }
  return summary
}

export async function processChannelReminders() {
  if (process.env.MINISTRY_OUTBOUND_DELIVERY_ENABLED !== "true" ||
    (process.env.VERCEL_ENV !== "production" && process.env.ALLOW_PREVIEW_DELIVERY !== "true") ||
    (await getNotificationTestMode()).enabled) return { skipped: true }
  const limit = Number.parseInt(process.env.MINISTRY_MAX_NOTIFICATION_RECIPIENTS || "25", 10)
  const { channelStatus } = await getLegacyAuth()
  return deliverChannelReminders(getPool(), channelStatus, Math.min(5, limit > 0 ? limit : 5), sendReliableEmail)
}
