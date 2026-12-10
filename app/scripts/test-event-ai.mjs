import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import {
  claudeRedirect, eventDraftSchema, hashToken, normalizeEventDraft, readClient, readClaudeClient, signClient, validRedirect, validVerifier,
} from "../src/server/mcp/protocol.ts"
import { applyMcpEventDraft } from "../src/react/components/ministry/eventAiForm.js"

const sample = {
  title: "Schola potluck",
  start: "2026-12-20T19:00",
  positions: [
    { name: "Set up tables", audience: "members", spots: 4 },
    { name: "Bring food", audience: "public" },
    { name: "Bring water", audience: "public", spots: 2 },
  ],
}
const normalized = normalizeEventDraft(sample)
assert.equal(normalized.title, sample.title)
assert.deepEqual(normalized.positions, sample.positions)
assert.equal(eventDraftSchema.additionalProperties, false)
assert.equal(normalizeEventDraft({ ...sample, publish: true }), null)
assert.equal(normalizeEventDraft({ ...sample, ministryId: "other" }), null)
assert.equal(normalizeEventDraft({ ...sample, start: "2026-02-30T09:00" }), null)
assert.equal(normalizeEventDraft({ ...sample, end: "2026-12-20T18:00" }), null)
assert.equal(normalizeEventDraft({ ...sample, positions: [{ name: "Set up", audience: "members", spots: 0 }] }), null)

const client = { name: "Test", redirects: ["https://example.test/callback"], id: "client", expiresAt: Date.now() + 60000 }
const clientId = signClient(client, "secret")
assert.deepEqual(readClient(clientId, "secret"), client)
assert.equal(readClient(clientId, "other"), null)
assert.equal(readClient(signClient({ ...client, expiresAt: 0 }, "secret"), "secret"), null)
const claude = { ...client, name: "Claude", redirects: [claudeRedirect] }
assert.deepEqual(readClaudeClient(signClient(claude, "secret"), "secret"), claude)
assert.equal(readClaudeClient(clientId, "secret"), null)
assert.equal(readClaudeClient(signClient({ ...claude, redirects: [claudeRedirect, client.redirects[0]] }, "secret"), "secret"), null)
assert.equal(readClaudeClient(signClient({ ...claude, redirects: ["https://claude.ai.example.test/api/mcp/auth_callback"] }, "secret"), "secret"), null)
assert.equal(validRedirect("https://example.test/callback"), true)
assert.equal(validRedirect("https://example.test/callback#bad"), false)
assert.equal(validRedirect("https://user:password@example.test/callback"), false)
assert.equal(validRedirect("http://example.test/callback"), false)
assert.equal(validRedirect("http://127.0.0.1:1234/callback"), true)
assert.equal(validVerifier("0".repeat(43)), true)
assert.equal(validVerifier("short"), false)
assert.equal(hashToken("test"), createHash("sha256").update("test").digest("base64url"))

const start = { title: "", startTime: "2026-12-10T09:00", endTime: "", endDate: "", allDay: false,
  participatingMinistryIds: [], inlineResponsibilities: [] }
const filled = applyMcpEventDraft(start, { ministryId: "selected-ministry", form: normalized })
assert.equal(filled.title, "Schola potluck")
assert.equal(filled.startTime, sample.start)
assert.equal(filled.participationType, "both")
assert.deepEqual(filled.participatingMinistryIds, ["selected-ministry"])
assert.equal(filled.inlineResponsibilities[0].quantityNeeded, 4)
assert.equal(filled.inlineResponsibilities[1].quantityNeeded, "")
assert.equal(filled.inlineResponsibilities[1].isPublicAssignment, true)

console.log("Verified MCP registration, PKCE helpers, draft boundaries, and event form population.")
