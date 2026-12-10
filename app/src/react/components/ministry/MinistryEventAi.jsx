import * as React from "react"
import { MINISTRY_SESSION_KEY } from "./MinistryLogin"

export const ministryMcpRequest = async (route, options = {}) => {
  const response = await fetch("/api/mcp/" + route, {
    ...options,
    headers: {
      Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.message || "Ministry could not complete the request")
  return result
}

export const useMinistryMcp = () => {
  const [access, setAccess] = React.useState(null)
  React.useEffect(() => {
    const controller = new AbortController()
    ministryMcpRequest("access", { signal: controller.signal }).then(setAccess).catch(() => {})
    return () => controller.abort()
  }, [])
  return access
}

const eventDraftPrompt = (endpoint) => [
    "Help me plan an event using the Ministry Event Drafting MCP connector.",
    `Ministry's public MCP endpoint is ${endpoint}.`,
    "If the connector is not available in this chat, guide me to Customize → Connectors → Add → Custom → Web. Use this URL and select OAuth with Automatic registration (DCR). Ask me to add and enable the connector, then sign in to Ministry if needed. Confirm the Ministry tools are available before drafting.",
    "Once connected, read the event drafting guide. Ask what I want to achieve and clarify any consequential missing details. Only use event information I choose to share, and avoid asking for member names, contact details, or credentials.",
    "Prepare an unpublished event draft using the Ministry tool and give me its review link. A Ministry admin will review and publish it in Ministry.",
  ].join("\n\n")

const MinistryEventAi = () => {
  const access = useMinistryMcp()
  if (!access?.allowed) return null
  const prompt = eventDraftPrompt(access.endpoint)
  return (
    <a href={"https://claude.ai/new?q=" + encodeURIComponent(prompt)} target="_blank" rel="noopener noreferrer"
      aria-label="Use AI with Claude" title="Open Claude with event drafting instructions"
      onClick={() => { navigator.clipboard?.writeText(prompt).catch(() => {}) }}
      className="self-end rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-semibold text-[#6f4f34] hover:bg-[#fbf8f4]">
      Use AI
    </a>
  )
}

export const MinistryMcpApproval = ({ userId }) => {
  const [approval, setApproval] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  React.useEffect(() => {
    const controller = new AbortController()
    ministryMcpRequest("approval?userId=" + encodeURIComponent(userId), { signal: controller.signal })
      .then(setApproval).catch(() => {})
    return () => controller.abort()
  }, [userId])
  if (!approval) return null
  const update = async (approved) => {
    setBusy(true)
    setError("")
    try {
      setApproval(await ministryMcpRequest("approval", { method: "POST", body: JSON.stringify({ userId, approved }) }))
    } catch (failure) {
      setError(failure.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mt-5 border-t border-gray-100 pt-4">
      <label className="flex items-center gap-2 text-sm font-semibold text-gray-800">
        <input type="checkbox" className="size-4 accent-[#896542]" checked={approval.approved}
          disabled={approval.automatic || busy} onChange={event => update(event.target.checked)} />
        Allow AI event drafting
      </label>
      <p className="mt-1 text-sm text-gray-600">
        {approval.automatic ? "Available through this account’s global role." : "Allows this member to connect an AI assistant and prepare event drafts for their ministries."}
      </p>
      {error && <p role="alert" className="mt-1 text-sm text-red-700">{error}</p>}
    </div>
  )
}

export default MinistryEventAi
