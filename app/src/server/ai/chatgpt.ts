import { createCipheriv, createDecipheriv, createHash, createPublicKey, randomBytes } from "node:crypto"
import jwt from "jsonwebtoken"
import { eventProposalInstructions, eventProposalSchema, extractEventNeeds, validateEventProposal } from "./event-proposal"

const issuer = "https://auth.openai.com"
const resource = "https://api.openai.com/v1"
export const callbackPath = "/api/ai/chatgpt/callback"

export const aiError = (message: string, status: number) => Object.assign(new Error(message), { status })
export const randomSecret = () => randomBytes(32).toString("base64url")

export const getChatGPTConfig = () => {
  const clientId = process.env.MINISTRY_AI_OPENAI_CLIENT_ID
  const clientSecret = process.env.MINISTRY_AI_OPENAI_CLIENT_SECRET
  const redirectUri = process.env.MINISTRY_AI_OPENAI_CALLBACK_URL
  const model = process.env.MINISTRY_AI_OPENAI_MODEL
  const scopes = (process.env.MINISTRY_AI_OPENAI_USAGE_SCOPES || "").trim().split(/\s+/).filter(Boolean)
  const key = Buffer.from(process.env.MINISTRY_AI_ENCRYPTION_KEY || "", "base64")
  if (process.env.MINISTRY_EVENT_AI_ENABLED !== "true" || !clientId || !clientSecret ||
      !redirectUri || !model || !scopes.length || key.length !== 32) return null
  const callback = URL.canParse(redirectUri) ? new URL(redirectUri) : null
  if (callback?.protocol !== "https:" || callback.pathname !== callbackPath ||
      callback.search || callback.hash || callback.username || callback.password) return null
  return { clientId, clientSecret, redirectUri, model, scopes, key }
}

export type ChatGPTConfig = NonNullable<ReturnType<typeof getChatGPTConfig>>
export type ChatGPTGrant = { accessToken: string; refreshToken: string | null; expiresAt: number }

export const seal = (config: ChatGPTConfig, purpose: string, payload: unknown) => {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", config.key, iv)
  cipher.setAAD(Buffer.from(purpose))
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url")
}

export const unseal = <T>(config: ChatGPTConfig, purpose: string, value: string): T | null => {
  try {
    const bytes = Buffer.from(value, "base64url")
    const decipher = createDecipheriv("aes-256-gcm", config.key, bytes.subarray(0, 12))
    decipher.setAAD(Buffer.from(purpose))
    decipher.setAuthTag(bytes.subarray(12, 28))
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"))
  } catch {
    return null
  }
}

export const authorizationUrl = (
  config: ChatGPTConfig, flow: { state: string; nonce: string; verifier: string },
) => {
  const url = new URL("/api/accounts/authorize", issuer)
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: "code",
    scope: ["openid", ...config.scopes].join(" "),
    resource,
    state: flow.state,
    nonce: flow.nonce,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(flow.verifier).digest("base64url"),
  }).toString()
  return url.href
}

const fetchOpenAI = (url: string, options: RequestInit = {}) =>
  fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(25_000) })
    .catch(() => { throw aiError("OpenAI is temporarily unavailable. Try again shortly.", 503) })

const requestToken = async (config: ChatGPTConfig, fields: Record<string, string>) => {
  const encode = (value: string) => new URLSearchParams({ value }).toString().slice(6)
  const basic = Buffer.from([config.clientId, config.clientSecret].map(encode).join(":")).toString("base64")
  const response = await fetchOpenAI(issuer + "/api/accounts/oauth/token", {
    method: "POST",
    headers: { Authorization: "Basic " + basic, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: config.clientId, resource, ...fields }),
  })
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    throw aiError("Connect ChatGPT again to authorize event drafting.", 401)
  }
  if (!response.ok) throw aiError("OpenAI authorization is temporarily unavailable.", 503)
  return response.json()
}

const readGrant = (token: any, config: ChatGPTConfig, previous?: ChatGPTGrant): ChatGPTGrant => {
  const grantedScopes = typeof token.scope === "string" ? token.scope : ""
  if ((grantedScopes && !config.scopes.every(value => grantedScopes.split(/\s+/).includes(value))) ||
      (!grantedScopes && !previous) || typeof token.access_token !== "string" || !token.access_token ||
      !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
    throw aiError("OpenAI did not grant access to ChatGPT plan usage.", 403)
  }
  return {
    accessToken: token.access_token,
    refreshToken: typeof token.refresh_token === "string" ? token.refresh_token : previous?.refreshToken || null,
    expiresAt: Date.now() + token.expires_in * 1000,
  }
}

export const exchangeAuthorization = async (
  config: ChatGPTConfig, flow: { verifier: string; nonce: string }, code: string,
) => {
  const token = await requestToken(config, {
    grant_type: "authorization_code", code, redirect_uri: config.redirectUri, code_verifier: flow.verifier,
  })
  const idToken = typeof token.id_token === "string" ? token.id_token : ""
  const header = jwt.decode(idToken, { complete: true })?.header
  if (header?.alg !== "RS256" || !header.kid) throw aiError("Invalid OpenAI identity response.", 401)
  const jwks = await fetchOpenAI(issuer + "/.well-known/jwks.json")
  const keys = jwks.ok ? (await jwks.json()).keys : []
  const jwk = Array.isArray(keys) && keys.find(key => key.kid === header.kid && key.kty === "RSA")
  if (!jwk) throw aiError("Unable to verify OpenAI sign-in.", 401)
  const claims = jwt.verify(idToken, createPublicKey({ key: jwk, format: "jwk" }), {
    issuer, audience: config.clientId, algorithms: ["RS256"],
  })
  if (typeof claims === "string" || !claims.sub || !claims.exp || claims.nonce !== flow.nonce) {
    throw aiError("Invalid OpenAI identity response.", 401)
  }
  return readGrant(token, config)
}

export const refreshAuthorization = async (config: ChatGPTConfig, previous: ChatGPTGrant) => {
  if (!previous.refreshToken) throw aiError("Connect ChatGPT again to authorize event drafting.", 401)
  const token = await requestToken(config, { grant_type: "refresh_token", refresh_token: previous.refreshToken })
  return readGrant(token, config, previous)
}

export const generateProposal = async (
  config: ChatGPTConfig, grant: ChatGPTGrant, needs: ReturnType<typeof extractEventNeeds>,
) => {
  const response = await fetchOpenAI(resource + "/responses", {
    method: "POST",
    headers: { Authorization: "Bearer " + grant.accessToken, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.model,
      instructions: eventProposalInstructions,
      input: JSON.stringify(needs),
      store: false,
      stream: true,
      max_output_tokens: 1024,
      text: { format: { type: "json_schema", name: "ministry_event_plan", strict: true, schema: eventProposalSchema } },
    }),
  })
  if (response.status === 401 || response.status === 403) {
    throw aiError("ChatGPT plan usage is unavailable for this connection. Reconnect to try again.", 401)
  }
  if (response.status === 429) throw aiError("ChatGPT has reached its current usage limit. Try again later.", 429)
  if (!response.ok) throw aiError("ChatGPT could not generate a draft. Try again or use the event form.", 502)
  try {
    const stream = await response.text()
    for (const line of stream.split(/\r?\n/)) {
      if (!line.startsWith("data: ")) continue
      const data = line.slice(6)
      if (data === "[DONE]") continue
      const message = JSON.parse(data)
      if (message.type !== "response.completed") continue
      const parts = message.response.output
        .filter((item: { type: string }) => item.type === "message")
        .flatMap((item: { content: unknown[] }) => item.content)
        .filter((part: { type: string }) => part.type === "output_text")
      return validateEventProposal(JSON.parse(parts.map((part: { text: string }) => part.text).join("")), needs.needs)
    }
  } catch {
    throw aiError("ChatGPT returned an unusable draft. Try again or use the event form.", 502)
  }
  throw aiError("ChatGPT did not complete the draft. Try again or use the event form.", 502)
}
