import { createHash, createHmac, timingSafeEqual } from "node:crypto"

export const claudeRedirect = "https://claude.ai/api/mcp/auth_callback"
export const draftScope = "events:draft"
export const resourcePath = "/api/mcp"
export const tokenPath = resourcePath + "/oauth/token"
export const resourceMetadataPath = "/.well-known/oauth-protected-resource/api/mcp"
export const registeredClientTTL = 365 * 24 * 60 * 60 * 1000
export const hashToken = (value: string) => createHash("sha256").update(value).digest("base64url")
export const isUUID = (value: unknown): value is string =>
  typeof value === "string" && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)
export const validVerifier = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9._~-]{43,128}$/.test(value)

export const validRedirect = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 1500) return false
  const url = URL.canParse(value) ? new URL(value) : null
  if (!url || url.hash || url.username || url.password || !url.hostname) return false
  return url.protocol === "https:" ||
    (url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))
}

const signature = (payload: string, key: string) =>
  createHmac("sha256", key).update("ministry-mcp-client:v1:" + payload).digest()
export type RegisteredClient = { name: string; redirects: string[]; expiresAt: number; id: string }
export const signClient = (client: RegisteredClient, key: string) => {
  const payload = Buffer.from(JSON.stringify(client)).toString("base64url")
  return payload + "." + signature(payload, key).toString("base64url")
}
export const readClient = (value: unknown, key: string): RegisteredClient | null => {
  if (typeof value !== "string" || value.length > 8500) return null
  const [payload, proof, extra] = value.split(".")
  if (!payload || !proof || extra !== undefined) return null
  const provided = Buffer.from(proof, "base64url")
  const expected = signature(payload, key)
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null
  try {
    const client = JSON.parse(Buffer.from(payload, "base64url").toString()) as RegisteredClient
    return client.expiresAt > Date.now() ? client : null
  } catch {
    return null
  }
}

export const readClaudeClient = (value: unknown, key: string) => {
  const client = readClient(value, key)
  return client?.redirects.length === 1 && client.redirects[0] === claudeRedirect ? client : null
}

const cleanText = (value: unknown, limit: number) =>
  typeof value === "string" && value.length <= limit ? value.trim() : ""

const localTimestamp = (value: unknown): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return false
  const date = new Date(value + "Z")
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 16) === value
}

export const eventDraftSchema = {
  type: "object",
  additionalProperties: false,
  required: ["title"],
  properties: {
    title: { type: "string", maxLength: 250 },
    description: { type: "string", maxLength: 2000 },
    start: { type: "string", description: "Chapel local time, YYYY-MM-DDTHH:mm. Omit if unknown." },
    end: { type: "string", description: "Chapel local time, YYYY-MM-DDTHH:mm. Omit if unknown." },
    positions: {
      type: "array", maxItems: 20,
      items: {
        type: "object", additionalProperties: false, required: ["name", "audience"],
        properties: {
          name: { type: "string", maxLength: 120 },
          audience: { type: "string", enum: ["members", "public"] },
          spots: { type: "integer", minimum: 1, maximum: 100 },
        },
      },
    },
  },
}

export const normalizeEventDraft = (value: unknown) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  if (Object.keys(body).some(key => !Object.hasOwn(eventDraftSchema.properties, key))) return null
  const { start, end, positions = [] } = body
  const title = cleanText(body.title, 250)
  const description = cleanText(body.description, 2000)
  if (!title || (body.description !== undefined && typeof body.description !== "string") ||
      (typeof body.description === "string" && body.description.length > 2000) ||
      (start !== undefined && !localTimestamp(start)) ||
      (end !== undefined && (!localTimestamp(end) || !start || end <= start)) ||
      !Array.isArray(positions) || positions.length > 20) return null

  const normalized = []
  for (const position of positions) {
    if (!position || typeof position !== "object" ||
        Object.keys(position).some(key => !["name", "audience", "spots"].includes(key))) return null
    const name = cleanText(position.name, 120)
    const { audience, spots } = position
    if (!name || !["members", "public"].includes(audience) ||
        (spots !== undefined && (!Number.isInteger(spots) || spots < 1 || spots > 100))) return null
    normalized.push({ name, audience, ...(spots === undefined ? {} : { spots }) })
  }
  return { title, description, start, end, positions: normalized }
}
