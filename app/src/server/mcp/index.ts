import { randomBytes, randomUUID } from "node:crypto"
import type { PoolClient } from "pg"
import { assertMinistryDatabaseIsolation, getPool } from "../database"
import { getBearerToken, json } from "../request"
import { getIdentityContext, getMinistryAccess, writeSchedulingAudit } from "../scheduling/authorization"
import eventGuide from "../ai/event-drafting.md?raw"
import {
  claudeRedirect, draftScope, eventDraftSchema, hashToken, isUUID, normalizeEventDraft, readClaudeClient,
  registeredClientTTL, resourceMetadataPath, resourcePath, signClient, validRedirect, validVerifier,
} from "./protocol"

const isSuperAdmin = (role: string) => role === "super_admin"
const opaqueToken = () => randomBytes(32).toString("base64url")
const oauthError = (error: string, status = 400) => json({ error }, status)
const tokenError = (error: string, reason: string, status = 400) => {
  console.warn("Ministry MCP OAuth token exchange rejected", { error, reason })
  return oauthError(error, status)
}
const httpError = (message: string, status: number) => Object.assign(new Error(message), { status })
const maxPayload = 30_000

export const mcpConfig = () => {
  const origin = process.env.MINISTRY_MCP_ORIGIN ||
    (process.env.VERCEL_ENV === "production" ? "https://ministry.mylatinmass.com" : "")
  const key = process.env.JWT_SECRET_KEY
  if (!origin || !key || !URL.canParse(origin)) return null
  const url = new URL(origin)
  if (origin !== url.origin || !validRedirect(origin)) return null
  return { origin, key, resource: origin + resourcePath }
}

type Config = NonNullable<ReturnType<typeof mcpConfig>>
const digest = (config: Config, token: string) => hashToken(config.resource + "\0" + token)
const parseBody = async (request: Request) => {
  const length = Number(request.headers.get("content-length"))
  if (length > maxPayload) throw httpError("Request is too large", 413)
  if (!request.body) return ""
  const reader = request.body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > maxPayload) {
        await reader.cancel()
        throw httpError("Request is too large", 413)
      }
      parts.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(parts).toString("utf8")
}
const parseJSON = async (request: Request) => {
  const text = await parseBody(request)
  try { return JSON.parse(text) } catch { throw httpError("Invalid JSON", 400) }
}

const withClient = async <T>(run: (client: PoolClient) => Promise<T>) => {
  await assertMinistryDatabaseIsolation()
  const client = await getPool().connect()
  try { return await run(client) } finally { client.release() }
}
const transaction = async <T>(client: PoolClient, run: () => Promise<T>) => {
  await client.query("BEGIN")
  try {
    const result = await run()
    await client.query("COMMIT")
    return result
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  }
}
const allowed = async (client: PoolClient, userId: string) => {
  const result = await client.query(
    `SELECT account.id, account.global_role, approval.user_id IS NOT NULL AS approved
     FROM ministry_accounts account LEFT JOIN ministry_mcp_approvals approval ON approval.user_id = account.id
     WHERE account.id = $1 AND account.status = 'active' AND NOT COALESCE(account.is_volunteer_profile, false)`,
    [userId],
  )
  const user = result.rows[0]
  return user && (user.approved || isSuperAdmin(user.global_role)) ? user : null
}
const ministryAccess = async (client: PoolClient, user: Record<string, any>, ministryId: string) => {
  const result = await client.query("SELECT id, name FROM ministries WHERE id = $1 AND status = 'active'", [ministryId])
  const access = result.rowCount ? await getMinistryAccess(client, user, ministryId) : null
  return { name: result.rows[0]?.name, canView: Boolean(access?.canView), canManage: Boolean(access?.canManage) }
}

type DraftMinistry = { id: string; name: string }
const eligibleMinistries = async (client: PoolClient, user: Record<string, any>, managedOnly: boolean) => {
  const managesAll = ["owner", "super_admin"].includes(user.global_role)
  const result = await client.query<DraftMinistry>(
    `SELECT m.id, m.name FROM ministries m WHERE m.status = 'active' AND ($2 OR EXISTS (
      SELECT 1 FROM ministry_members mm
      WHERE mm.ministry_id = m.id AND mm.user_id = $1 AND mm.status = 'active'
      AND (NOT $3 OR mm.level IN ('owner', 'admin'))
    )) ORDER BY m.name, m.id`,
    [user.id, managesAll, managedOnly],
  )
  return result.rows
}

// A null grant follows the account's current management permissions. Older grants stay ministry-specific.
const grantedMinistries = async (client: PoolClient, user: Record<string, any>, ministryId: string | null) => {
  if (ministryId === null) return eligibleMinistries(client, user, true)
  const access = await ministryAccess(client, user, ministryId)
  return access.canView ? [{ id: ministryId, name: access.name as string }] : []
}

export const mcpMetadata = (kind: "resource" | "issuer") => {
  const config = mcpConfig()
  if (!config) return json({ message: "Ministry MCP is unavailable" }, 404)
  const { origin, resource } = config
  return kind === "resource"
    ? json({ resource, authorization_servers: [origin], scopes_supported: [draftScope], bearer_methods_supported: ["header"], resource_name: "Ministry Event Drafting" })
    : json({
      issuer: origin,
      authorization_endpoint: origin + "/mcp/authorize",
      token_endpoint: origin + "/api/mcp/oauth/token",
      registration_endpoint: origin + "/api/mcp/oauth/register",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
      scopes_supported: [draftScope],
    })
}

export const registerMcpClient = async (request: Request, config: Config) => {
  if (request.method !== "POST") return oauthError("invalid_request", 405)
  const body = await parseJSON(request)
  const redirects = body?.redirect_uris
  if (!Array.isArray(redirects) || redirects.length !== 1 || redirects[0] !== claudeRedirect) {
    return json({ error: "invalid_redirect_uri", error_description: "Ministry Event Drafting is available through the Claude connector." }, 400)
  }
  if (body.token_endpoint_auth_method != null && body.token_endpoint_auth_method !== "none") {
    return oauthError("invalid_client_metadata")
  }
  const name = typeof body.client_name === "string" ? body.client_name.trim().slice(0, 100) : ""
  const clientId = signClient({
    id: randomUUID(), name: name || "Claude", redirects, expiresAt: Date.now() + registeredClientTTL,
  }, config.key)
  return json({
    client_id: clientId, client_name: name || "Claude", redirect_uris: redirects,
    token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"], scope: draftScope,
  }, 201)
}

const consentRequest = (params: unknown, config: Config) => {
  if (typeof params !== "string" || params.length > 13_000) throw httpError("Invalid authorization request", 400)
  const query = new URLSearchParams(params)
  const clientId = query.get("client_id") || ""
  const registered = readClaudeClient(clientId, config.key)
  const redirect = query.get("redirect_uri") || ""
  const resource = query.get("resource")
  const state = query.get("state")
  const challenge = query.get("code_challenge") || ""
  if (!registered || !registered.redirects.includes(redirect) || (resource && resource !== config.resource) ||
      query.get("response_type") !== "code" || query.get("code_challenge_method") !== "S256" ||
      !/^[a-zA-Z0-9_-]{43}$/.test(challenge) || (query.get("scope") && query.get("scope") !== draftScope) ||
      !state || state.length > 1000) throw httpError("Invalid or expired authorization request", 400)
  return { clientId, registered, redirect, challenge, state }
}

const exchange = async (request: Request, config: Config) => {
  if (request.method !== "POST") return oauthError("invalid_request", 405)
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") {
    return tokenError("invalid_request", "content_type")
  }
  const body = new URLSearchParams(await parseBody(request))
  const clientId = body.get("client_id") || ""
  const resource = body.get("resource")
  if (!readClaudeClient(clientId, config.key)) return tokenError("invalid_client", "client_registration", 401)
  if (resource && resource !== config.resource) return tokenError("invalid_target", "resource")
  const scope = body.get("scope")
  if (scope && scope !== draftScope) return tokenError("invalid_scope", "scope")
  const grant = body.get("grant_type")
  if (grant !== "authorization_code" && grant !== "refresh_token") return tokenError("unsupported_grant_type", "grant_type")
  return withClient(client => transaction(client, async () => {
    const verifier = body.get("code_verifier")
    const code = body.get("code")
    const refresh = body.get("refresh_token")
    let result
    if (grant === "authorization_code") {
      if (!validVerifier(verifier) || !code) return tokenError("invalid_grant", "missing_code_or_verifier")
      const redirect = body.get("redirect_uri")
      if (redirect !== claudeRedirect) return tokenError("invalid_grant", "redirect_uri")
      result = await client.query(
        `DELETE FROM ministry_mcp_codes WHERE code_hash=$1 AND client_id=$2 AND redirect_uri=$3
         AND challenge=$4 AND expires_at>now() RETURNING user_id, ministry_id`,
        [digest(config, code), clientId, redirect, hashToken(verifier)],
      )
    } else {
      if (!refresh) return tokenError("invalid_grant", "missing_refresh_token")
      result = await client.query(
        `DELETE FROM ministry_mcp_tokens WHERE refresh_hash=$1 AND client_id=$2
         AND refresh_expires_at>now() RETURNING user_id, ministry_id`,
        [digest(config, refresh), clientId],
      )
    }
    const record = result.rows[0]
    if (!record) return tokenError("invalid_grant", "grant_lookup")
    const user = await allowed(client, record.user_id)
    if (!user || !(await grantedMinistries(client, user, record.ministry_id)).length) return tokenError("invalid_grant", "access")
    const token = opaqueToken()
    const refreshToken = opaqueToken()
    await client.query(
      `INSERT INTO ministry_mcp_tokens
       (token_hash,refresh_hash,user_id,ministry_id,client_id,expires_at,refresh_expires_at)
       VALUES ($1,$2,$3,$4,$5,now()+INTERVAL '1 hour',now()+INTERVAL '30 days')`,
      [digest(config, token), digest(config, refreshToken), record.user_id, record.ministry_id, clientId],
    )
    return json({ access_token: token, token_type: "Bearer", expires_in: 3600, refresh_token: refreshToken, scope: draftScope }, 200, { Pragma: "no-cache" })
  }))
}

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"]
const tools = [
  { name: "get_event_drafting_guide", description: "Read the Ministry event form guide and limits before proposing an event.", inputSchema: { type: "object", additionalProperties: false }, annotations: { readOnlyHint: true } },
  { name: "list_event_ministries", description: "List the ministries this connection may draft events for. If several are available, ask which ministry should own the draft when the user has not specified one.", inputSchema: { type: "object", additionalProperties: false }, annotations: { readOnlyHint: true, openWorldHint: false } },
  {
    name: "prepare_event_draft",
    description: "Save an unpublished event proposal and return a Ministry review link. Use only event details supplied by the user. Publishing requires a Ministry admin.",
    inputSchema: {
      ...eventDraftSchema,
      properties: {
        ...eventDraftSchema.properties,
        ministryId: { type: "string", description: "Ministry ID from list_event_ministries. Required when more than one ministry is available." },
      },
    },
    annotations: { destructiveHint: false, openWorldHint: false },
  },
].map(tool => {
  const securitySchemes = [{ type: "oauth2", scopes: [draftScope] }]
  return { ...tool, securitySchemes, _meta: { securitySchemes } }
})

const runMcp = async (request: Request, config: Config) => {
  if (request.method !== "POST") return json({ message: "Use POST" }, 405, { Allow: "POST" })
  const origin = request.headers.get("origin")
  if (origin && origin !== config.origin) return json({ message: "Unsupported browser origin" }, 403)
  const rpc = await parseJSON(request)
  const id = rpc?.id
  const response = (result: unknown) => json({ jsonrpc: "2.0", id, result })
  const error = (code: number, message: string) => json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } })
  if (rpc?.jsonrpc !== "2.0" || typeof rpc.method !== "string") return error(-32600, "Invalid request")
  if (id === undefined) return new Response(null, { status: 202 })
  if (typeof id !== "string" && typeof id !== "number") return error(-32600, "Invalid request ID")
  if (rpc.method === "initialize") return response({
    protocolVersion: versions.includes(rpc.params?.protocolVersion) ? rpc.params.protocolVersion : versions[0],
    capabilities: { tools: {} },
    serverInfo: { name: "ministry-event-drafting", version: "1.0.0" },
  })
  if (rpc.method === "ping") return response({})
  if (rpc.method === "tools/list") return response({ tools })
  if (rpc.method !== "tools/call") return error(-32601, "Unknown method")
  const bearer = getBearerToken(request)
  const challenge = (status: number, errorCode: string) => json({ error: errorCode }, status, {
    "WWW-Authenticate": `Bearer resource_metadata="${config.origin + resourceMetadataPath}", scope="${draftScope}", error="${errorCode}"`,
  })
  if (!bearer) return challenge(401, "invalid_token")
  return withClient(async client => {
    const result = await client.query(
      "SELECT user_id,ministry_id,client_id FROM ministry_mcp_tokens WHERE token_hash=$1 AND expires_at>now()",
      [digest(config, bearer)],
    )
    const token = result.rows[0]
    if (!token || !readClaudeClient(token.client_id, config.key)) return challenge(401, "invalid_token")
    const user = await allowed(client, token.user_id)
    const ministries = user ? await grantedMinistries(client, user, token.ministry_id) : []
    if (!ministries.length) return challenge(403, "insufficient_scope")
    if (rpc.params?.name === "get_event_drafting_guide") return response({ content: [{ type: "text", text: eventGuide }] })
    if (rpc.params?.name === "list_event_ministries") {
      return response({ content: [{ type: "text", text: JSON.stringify(ministries) }] })
    }
    if (rpc.params?.name !== "prepare_event_draft") return error(-32602, "Unknown tool")
    const toolError = (text: string) => response({ isError: true, content: [{ type: "text", text }] })
    const args = rpc.params.arguments
    if (!args || typeof args !== "object" || Array.isArray(args)) return toolError("Provide an event draft object.")
    const { ministryId, ...fields } = args
    const ministry = ministryId === undefined && ministries.length === 1
      ? ministries[0]
      : ministries.find(item => item.id === ministryId)
    if (!ministry) return toolError("Choose a ministry using list_event_ministries. Ask the user if the ministry is unclear.")
    const form = normalizeEventDraft(fields)
    if (!form) return toolError("Check the title, dates, positions, and spot counts. Only fields in the tool schema are allowed.")
    const draft = await client.query(
      "INSERT INTO ministry_mcp_event_drafts (user_id,ministry_id,form) VALUES ($1,$2,$3::JSONB) RETURNING id",
      [token.user_id,ministry.id,JSON.stringify(form)],
    )
    const reviewUrl = config.origin + "/?section=events&aiDraft=" + draft.rows[0].id
    return response({ content: [{ type: "text", text: `Event draft prepared. Open ${reviewUrl} in Ministry for admin review and publication.` }] })
  })
}

const manage = async (route: string, request: Request, config: Config) => withClient(async client => {
  const context = await getIdentityContext(client, request).catch(() => { throw httpError("Sign in to Ministry", 401) })
  if (context.isManagedProfile || context.isEmailLinkSession) throw httpError("Sign in with your own Ministry account and password", 403)
  const userId = context.user.id
  const method = request.method
  const query = new URL(request.url).searchParams
  if (route === "access" && method === "GET") return json({ allowed: Boolean(await allowed(client, userId)), endpoint: config.resource })
  if (route === "approval" && (method === "GET" || method === "POST")) {
    if (!isSuperAdmin(context.actor.global_role)) throw httpError("Super Admin access is required", 403)
    const body = method === "POST" ? await parseJSON(request) : null
    const targetId = body?.userId || query.get("userId")
    if (!isUUID(targetId)) throw httpError("Choose a Ministry member", 400)
    const target = await client.query("SELECT id,status,global_role FROM ministry_accounts WHERE id=$1", [targetId])
    const member = target.rows[0]
    if (!member) throw httpError("Member not found", 404)
    if (method === "GET") return json({ approved: Boolean(await allowed(client, targetId)), automatic: isSuperAdmin(member.global_role) })
    if (typeof body.approved !== "boolean" || isSuperAdmin(member.global_role) || member.status !== "active") throw httpError("Choose an active member", 400)
    await transaction(client, async () => {
      if (body.approved) {
        await client.query("INSERT INTO ministry_mcp_approvals (user_id,approved_by) VALUES ($1,$2) ON CONFLICT DO NOTHING", [targetId, userId])
      } else {
        await client.query("DELETE FROM ministry_mcp_approvals WHERE user_id=$1", [targetId])
        await client.query("DELETE FROM ministry_mcp_tokens WHERE user_id=$1", [targetId])
        await client.query("DELETE FROM ministry_mcp_codes WHERE user_id=$1", [targetId])
      }
      await writeSchedulingAudit(client, context, { action: "mcp.event_drafting_access_changed", entityType: "member", entityId: targetId, afterData: { approved: body.approved } })
    })
    return json({ approved: body.approved, automatic: false })
  }
  const user = await allowed(client, userId)
  if (route === "draft" && method === "GET") {
    const id = query.get("id")
    if (!isUUID(id)) throw httpError("Draft not found", 404)
    const result = await client.query("SELECT user_id,ministry_id,form FROM ministry_mcp_event_drafts WHERE id=$1 AND expires_at>now()", [id])
    const draft = result.rows[0]
    const access = draft && await ministryAccess(client, context.user, draft.ministry_id)
    if (!draft || (!access?.canManage && (!access?.canView || !user || draft.user_id !== userId))) throw httpError("Draft not found or access has expired", 404)
    return json({ id, ministryId: draft.ministry_id, ministryName: access.name, canManage: access.canManage, form: draft.form })
  }
  if (!user) throw httpError("Ask a Ministry Super Admin to approve event drafting access", 403)
  if (route !== "consent" || (method !== "GET" && method !== "POST")) throw httpError("Method not allowed", 405)
  const body = method === "POST" ? await parseJSON(request) : null
  const consent = consentRequest(body?.query || query.get("query"), config)
  if (method === "GET") {
    const managed = await eligibleMinistries(client, user, true)
    const allManaged = managed.length > 0
    const ministries = allManaged ? managed : await eligibleMinistries(client, user, false)
    return json({ clientName: consent.registered.name, callbackHost: new URL(consent.redirect).host, allManaged, ministries })
  }
  const redirect = new URL(consent.redirect)
  redirect.searchParams.set("state", consent.state)
  redirect.searchParams.set("iss", config.origin)
  if (body.approve === false) {
    redirect.searchParams.set("error", "access_denied")
  } else {
    if (body.approve !== true || (body.ministryId !== null && !isUUID(body.ministryId)) ||
        !(await grantedMinistries(client, user, body.ministryId)).length) {
      throw httpError("Choose a ministry you have access to", 403)
    }
    const code = opaqueToken()
    await client.query(
      `INSERT INTO ministry_mcp_codes (code_hash,user_id,ministry_id,client_id,redirect_uri,challenge,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,now()+INTERVAL '5 minutes')`,
      [digest(config, code),userId,body.ministryId,consent.clientId,consent.redirect,consent.challenge],
    )
    redirect.searchParams.set("code", code)
  }
  return json({ redirect: redirect.href })
})

export const handleMinistryMcp = async (request: Request, route = "") => {
  const config = mcpConfig()
  if (!config) return route === "access" ? json({ allowed: false }) : json({ message: "Ministry MCP is unavailable" }, 404)
  try {
    if (!route) return await runMcp(request, config)
    if (route === "oauth/register") return await registerMcpClient(request, config)
    if (route === "oauth/token") return await exchange(request, config)
    return await manage(route, request, config)
  } catch (error) {
    const status = Number((error as { status?: number } | null)?.status) || 500
    if (route === "oauth/token") return tokenError(status === 500 ? "server_error" : "invalid_request", "exception", status)
    return json({ message: status === 500 ? "Ministry could not complete the request" : (error as Error).message }, status)
  }
}
