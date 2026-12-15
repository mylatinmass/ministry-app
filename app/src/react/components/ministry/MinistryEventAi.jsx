import { ministryFetch as fetch } from "../../utils/deviceSession"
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
  'Check whether the Ministry tool prepare_event_draft is available in this chat. If it is, skip setup and ask me, “What would you like to achieve with this event?”',
  `If the tool is missing, ask me to enable my Ministry connector in this chat. Give setup instructions only if I haven’t added it yet. The server is ${endpoint} and uses OAuth with Automatic registration (DCR).`,
  "Use the Ministry drafting guide and the event details I share. Ask for clarification as needed, then prepare an unpublished draft and give me the Ministry review link.",
].join("\n\n")

const MinistryEventAi = () => {
  const access = useMinistryMcp()
  if (!access?.allowed) return null
  const prompt = eventDraftPrompt(access.endpoint)
  return (
    <a href={"https://claude.ai/new?q=" + encodeURIComponent(prompt)} target="_blank" rel="noopener noreferrer"
      aria-label="Use AI with Claude" title="Open Claude with event drafting instructions"
      onClick={() => { navigator.clipboard?.writeText(prompt).catch(() => {}) }}
      className="self-end rounded-lg border-2 border-transparent bg-[linear-gradient(white,white),linear-gradient(105deg,#7c3aed,#f97316)] [background-clip:padding-box,border-box] [background-origin:padding-box,border-box] px-4 py-2 text-sm font-semibold hover:bg-[linear-gradient(#fff7ed,#fff7ed),linear-gradient(105deg,#7c3aed,#f97316)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-violet-700 forced-colors:border-[ButtonText]">
      <span className="bg-[linear-gradient(105deg,#6d28d9,#c2410c)] bg-clip-text text-transparent forced-colors:bg-none forced-colors:text-[ButtonText]">Use AI</span>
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
