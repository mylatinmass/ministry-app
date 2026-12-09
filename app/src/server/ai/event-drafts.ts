import { randomUUID } from "node:crypto"
import type { PoolClient } from "pg"
import { getPool } from "../database"
import { json } from "../request"
import { getIdentityContext, requireMinistryAccess } from "../scheduling/authorization"
import { saveAssistedEventDraft } from "../scheduling/events"
import {
  aiError, authorizationUrl, exchangeAuthorization, generateProposal, getChatGPTConfig,
  randomSecret, refreshAuthorization, seal, unseal,
} from "./chatgpt"
import type { ChatGPTConfig, ChatGPTGrant } from "./chatgpt"
import { extractEventNeeds } from "./event-proposal"
import type { validateEventProposal } from "./event-proposal"

const cookieName = "__Host-ministry-ai"
const aiCookie = (value: string, seconds = 600) =>
  `${cookieName}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${seconds}`
const readCookie = (request: Request) => request.headers.get("cookie")?.split(";")
  .map(part => part.trim()).find(part => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1) || ""
const grantPurpose = (userId: string) => `chatgpt-grant:${userId}`
const isId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id)
const isDate = (time: unknown): time is string =>
  typeof time === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(time) &&
  !Number.isNaN(new Date(time).getTime())
const lengthLimited = (value: unknown, max: number) => typeof value === "string" && value.length <= max ? value.trim() : ""

type OAuthFlow = { userId: string; ministryId: string; state: string; verifier: string; nonce: string; expiresAt: number }
type Proposal = ReturnType<typeof validateEventProposal> & { id: string; userId: string; ministryId: string; expiresAt: number }

const inTransaction = async <T>(client: PoolClient, task: () => Promise<T>) => {
  await client.query("BEGIN")
  try {
    const result = await task()
    await client.query("COMMIT")
    return result
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  }
}

const getGrant = (config: ChatGPTConfig, credentials: string, userId: string) =>
  unseal<ChatGPTGrant>(config, grantPurpose(userId), credentials || "")

const loadGrant = (client: PoolClient, config: ChatGPTConfig, userId: string) =>
  inTransaction(client, async () => {
    const result = await client.query(
      "SELECT credentials FROM ministry_ai_connections WHERE user_id = $1 FOR UPDATE", [userId],
    )
    const grant = getGrant(config, result.rows[0]?.credentials, userId)
    if (!grant) throw aiError("Connect ChatGPT to generate a draft.", 401)
    if (grant.expiresAt > Date.now() + 30_000) return grant
    const refreshed = await refreshAuthorization(config, grant)
    await client.query(
      "UPDATE ministry_ai_connections SET credentials = $2, updated_at = now() WHERE user_id = $1",
      [userId, seal(config, grantPurpose(userId), refreshed)],
    )
    return refreshed
  })

const finishPage = (connected: boolean, cookie = aiCookie("", 0)) => new Response(
  '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Ministry · ChatGPT authorization</title><main><h1>' +
    (connected ? "ChatGPT authorized" : "ChatGPT authorization incomplete") +
    '</h1><p>Close this tab and return to Ministry to continue.</p></main></html>',
  { status: connected ? 200 : 400, headers: {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Set-Cookie": cookie,
  } },
)

export const handleChatGPTCallback = async (request: Request) => {
  const config = getChatGPTConfig()
  if (!config || request.method !== "GET") return finishPage(false)
  const url = new URL(request.url)
  const flow = unseal<OAuthFlow>(config, "chatgpt-oauth", readCookie(request))
  const code = url.searchParams.get("code")
  if (!flow || flow.expiresAt <= Date.now() || url.searchParams.get("state") !== flow.state ||
      !code || url.searchParams.has("error")) return finishPage(false)
  try {
    const grant = await exchangeAuthorization(config, flow, code)
    const payload = { grant, userId: flow.userId, ministryId: flow.ministryId, expiresAt: Date.now() + 120_000 }
    const id = randomUUID()
    await getPool().query("DELETE FROM ministry_ai_oauth_handoffs WHERE expires_at <= now()")
    await getPool().query(
      "INSERT INTO ministry_ai_oauth_handoffs (id, payload, expires_at) VALUES ($1, $2, $3)",
      [id, seal(config, "chatgpt-handoff", payload), new Date(payload.expiresAt)],
    )
    return finishPage(true, aiCookie(id, 120))
  } catch {
    return finishPage(false)
  }
}

const completeConnection = async (
  client: PoolClient, config: ChatGPTConfig, request: Request, userId: string, ministryId: string,
) => {
  const reference = readCookie(request)
  if (!isId(reference)) return false
  return inTransaction(client, async () => {
    const result = await client.query(
      "SELECT payload FROM ministry_ai_oauth_handoffs WHERE id = $1 AND expires_at > now() FOR UPDATE",
      [reference],
    )
    const connection = unseal<{ grant: ChatGPTGrant; userId: string; ministryId: string; expiresAt: number }>(
      config, "chatgpt-handoff", result.rows[0]?.payload || "",
    )
    if (!connection || connection.expiresAt <= Date.now() || connection.userId !== userId ||
        connection.ministryId !== ministryId) return false
    await client.query(
      `INSERT INTO ministry_ai_connections (user_id, credentials) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET credentials = excluded.credentials, updated_at = now()`,
      [userId, seal(config, grantPurpose(userId), connection.grant)],
    )
    await client.query("DELETE FROM ministry_ai_oauth_handoffs WHERE id = $1", [reference])
    return true
  })
}

export const handleEventAIDrafts = async (request: Request) => {
  const config = getChatGPTConfig()
  if (!config) return request.method === "GET" ? json({ available: false }) : json({ message: "Event AI is unavailable." }, 503)
  if (!["GET", "POST"].includes(request.method)) return json({ message: "Method not allowed." }, 405)

  const body = request.method === "POST" ? await request.json().catch(() => null) : null
  const ministryId = request.method === "GET" ? new URL(request.url).searchParams.get("ministryId") : body?.ministryId
  if (!isId(ministryId)) return json({ message: "Choose a ministry." }, 400)
  const client = await getPool().connect()
  let clientReleased = false
  try {
    const context = await getIdentityContext(client, request)
      .catch(() => { throw aiError("Sign in to Ministry to continue.", 401) })
    if (context.isManagedProfile) {
      throw aiError("Use your own Ministry account and sign in to manage event drafts.", 403)
    }
    const userId = context.user.id
    await requireMinistryAccess(client, context.user, ministryId, true)
    const ministry = await client.query("SELECT id FROM ministries WHERE id = $1 AND status = 'active'", [ministryId])
    if (!ministry.rowCount) throw aiError("Choose an active ministry.", 404)

    if (request.method === "GET") {
      const result = await client.query("SELECT credentials FROM ministry_ai_connections WHERE user_id = $1", [userId])
      const grant = getGrant(config, result.rows[0]?.credentials, userId)
      return json({ available: true, connected: Boolean(grant && (grant.refreshToken || grant.expiresAt > Date.now())) })
    }

    switch (body.action) {
      case "connect": {
        const flow: OAuthFlow = {
          userId, ministryId, state: randomSecret(), verifier: randomSecret(), nonce: randomSecret(),
          expiresAt: Date.now() + 600_000,
        }
        return json({ authorizationUrl: authorizationUrl(config, flow) }, 200, {
          "Set-Cookie": aiCookie(seal(config, "chatgpt-oauth", flow)),
        })
      }
      case "complete": {
        const connected = await completeConnection(client, config, request, userId, ministryId)
        return json({ connected }, 200, connected ? { "Set-Cookie": aiCookie("", 0) } : {})
      }
      case "disconnect":
        await client.query("DELETE FROM ministry_ai_connections WHERE user_id = $1", [userId])
        return json({ connected: false }, 200, { "Set-Cookie": aiCookie("", 0) })
      case "generate": {
        const description = lengthLimited(body.description, 2000)
        if (!description) throw aiError("Describe the event in 2,000 characters or fewer.", 400)
        const needs = extractEventNeeds(description)
        if (!needs.needs.length) {
          throw aiError("Describe who should set up tables, bring food or water, clean up, or welcome guests. Other duties can be added in the event editor.", 400)
        }
        const grant = await loadGrant(client, config, userId)
        client.release()
        clientReleased = true
        const result = await generateProposal(config, grant, needs)
        const proposal: Proposal = {
          ...result, id: randomUUID(), userId, ministryId, expiresAt: Date.now() + 30 * 60_000,
        }
        return json({
          eventKind: needs.eventKind,
          positions: result.positions,
          participation: result.participation,
          proposal: seal(config, "event-draft", proposal),
        })
      }
      case "save": {
        const proposal = unseal<Proposal>(config, "event-draft", lengthLimited(body.proposal, 8192))
        if (!proposal || proposal.userId !== userId || proposal.ministryId !== ministryId || proposal.expiresAt <= Date.now()) {
          throw aiError("This proposal has expired. Generate it again before saving.", 400)
        }
        const { startTime, endTime, roomIds, spots } = body
        const title = lengthLimited(body.title, 250)
        const description = lengthLimited(body.eventDescription, 5000)
        const location = lengthLimited(body.location, 500)
        if (!title || !isDate(startTime) || !isDate(endTime) || !Array.isArray(roomIds) || roomIds.length > 50 ||
            !roomIds.every(isId) || !Array.isArray(spots) || spots.length !== proposal.positions.length ||
            !spots.every((value: number) => Number.isInteger(value) && value >= 1 && value <= 100)) {
          throw aiError("Enter an event name, valid dates and times, and 1–100 spots for each position.", 400)
        }
        const event = await inTransaction(client, async () => {
          const inserted = await client.query(
            `INSERT INTO ministry_ai_draft_saves (proposal_id, user_id) VALUES ($1, $2)
             ON CONFLICT DO NOTHING RETURNING proposal_id`,
            [proposal.id, userId],
          )
          if (!inserted.rowCount) {
            const saved = await client.query(
              `SELECT event.id, event.title, event.start_time, event.end_time, event.status
               FROM ministry_ai_draft_saves draft
               JOIN events event ON event.id = draft.event_id
               WHERE draft.proposal_id = $1 AND draft.user_id = $2 AND event.status <> 'archived'`,
              [proposal.id, userId],
            )
            if (!saved.rows[0]) throw aiError("This draft was previously saved. Generate another proposal to create a new draft.", 409)
            return saved.rows[0]
          }
          const id = await saveAssistedEventDraft(client, context, {
            title, description, location, ministryId, startTime, endTime, roomIds: [...new Set<string>(roomIds)],
            participation: proposal.participation,
            positions: proposal.positions.map((position, index) => ({ ...position, spots: spots[index] })),
          })
          await client.query("UPDATE ministry_ai_draft_saves SET event_id = $2 WHERE proposal_id = $1", [proposal.id, id])
          return { id, title, start_time: startTime, end_time: endTime, status: "draft" }
        })
        return json({ event })
      }
      default:
        return json({ message: "Unknown event draft action." }, 400)
    }
  } catch (error) {
    const status = Number((error as { status?: number } | null)?.status)
    return json({ message: status >= 400 && status < 600 ? (error as Error).message : "Event AI could not complete this request. Try again." },
      status >= 400 && status < 600 ? status : 500)
  } finally {
    if (!clientReleased) client.release()
  }
}
