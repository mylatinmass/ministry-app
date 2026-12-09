import * as React from "react"
import { createPortal } from "react-dom"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import useAccessibleDialog from "../../hooks/useAccessibleDialog"
import { MINISTRY_SESSION_KEY } from "./MinistryLogin"
import { readEventFormDetails } from "./eventAiForm"

const secondary = "rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-semibold text-[#6f4f34] hover:bg-[#fbf8f4] disabled:opacity-50"
const primary = "rounded-lg bg-[#896542] px-4 py-2 text-sm font-semibold text-white hover:bg-[#6f4f34] disabled:opacity-50"
const inputClass = "mt-1 w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900"

const aiRequest = async (ministryId, payload, signal) => {
  const url = new URL(getFunctionEndpoint("ai/event-drafts"), window.location.origin)
  const headers = { Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}` }
  const options = { headers, signal }
  if (payload) {
    headers["Content-Type"] = "application/json"
    options.method = "POST"
    options.body = JSON.stringify({ ...payload, ministryId })
  } else {
    url.searchParams.set("ministryId", ministryId)
  }
  const response = await fetch(url, options)
  const result = await response.json()
  if (!response.ok) throw Object.assign(new Error(result.message), { status: response.status })
  return result
}

const MinistryEventAi = ({ ministry, ministries, onFill }) => {
  const [selectedMinistryId, setSelectedMinistryId] = React.useState(ministry.id)
  const selectedMinistry = ministries.find(item => item.id === selectedMinistryId) || ministry
  const [status, setStatus] = React.useState(null)
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [waiting, setWaiting] = React.useState(false)
  const [error, setError] = React.useState("")
  const [description, setDescription] = React.useState("")
  const close = () => {
    if (!busy) setOpen(false)
  }
  const dialogRef = useAccessibleDialog(open, close)

  React.useEffect(() => {
    const controller = new AbortController()
    aiRequest(ministry.id, null, controller.signal)
      .then(setStatus).catch(() => { if (!controller.signal.aborted) setStatus({ available: false }) })
    return () => controller.abort()
  }, [ministry.id])

  const show = () => {
    setError("")
    setSelectedMinistryId(ministry.id)
    setWaiting(false)
    setDescription("")
    setOpen(true)
  }

  const run = async (task) => {
    setBusy(true)
    setError("")
    try {
      await task()
    } catch (cause) {
      setError(cause.message || "Unable to complete the request. Try again.")
      if (cause.status === 401) {
        setStatus({ available: true, connected: false })
        setWaiting(false)
      }
    } finally {
      setBusy(false)
    }
  }

  const connect = () => {
    const tab = window.open("about:blank", "_blank")
    if (!tab) {
      setError("Allow pop-ups for Ministry and try connecting again.")
      return
    }
    tab.opener = null
    run(async () => {
      try {
        const result = await aiRequest(selectedMinistry.id, { action: "connect" })
        tab.location.replace(result.authorizationUrl)
        setWaiting(true)
      } catch (cause) {
        tab.close()
        throw cause
      }
    })
  }

  const checkConnection = () => run(async () => {
    const { connected } = await aiRequest(selectedMinistry.id, { action: "complete" })
    if (!connected) throw new Error("Authorization is incomplete. Finish in the ChatGPT tab or reconnect.")
    setWaiting(false)
    setStatus({ available: true, connected: true })
  })

  const disconnect = () => run(async () => {
    await aiRequest(selectedMinistry.id, { action: "disconnect" })
    setStatus({ available: true, connected: false })
  })

  const generate = (event) => {
    event.preventDefault()
    run(async () => {
      const result = await aiRequest(selectedMinistry.id, { action: "generate", description })
      onFill(result, readEventFormDetails(description), selectedMinistry)
      setOpen(false)
    })
  }

  return (
    <>
      <button type="button" onClick={show} className={`${secondary} self-end`}>Use AI</button>
      {open && createPortal(
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4"
          onClick={(event) => {
            event.stopPropagation()
            if (event.currentTarget === event.target) close()
          }}>
          <section role="dialog" aria-modal="true" aria-labelledby="ministry-ai-title" tabIndex={-1}
            ref={dialogRef} className="max-h-[90dvh] w-full max-w-xl overflow-y-auto rounded-2xl bg-white p-5 shadow-xl sm:p-6"
            onSubmit={(event) => event.stopPropagation()}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 id="ministry-ai-title" className="century-font text-2xl text-gray-900">Fill the event form with ChatGPT</h3>
                {ministries.length < 2 && <p className="mt-1 text-sm text-gray-600">{selectedMinistry.name}</p>}
              </div>
              <button type="button" onClick={close} disabled={busy} className={secondary}>Close</button>
            </div>

            {status?.available && ministries.length > 1 && (
              <label className="mt-5 block text-sm font-semibold text-gray-700">
                Ministry
                <select className={inputClass} value={selectedMinistry.id} disabled={busy || waiting}
                  onChange={event => setSelectedMinistryId(event.target.value)}>
                  {ministries.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
            )}
            {error && <p role="alert" className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p>}

            {!status?.available ? (
              <p className="mt-5 text-sm text-gray-700" role="status">
                {status ? "ChatGPT event drafting is currently unavailable. It requires an approved OpenAI connection for the Ministry app. You can still fill in the event form." : "Checking ChatGPT availability…"}
              </p>
            ) : !status.connected ? (
              <div className="mt-5 space-y-4">
                <p className="text-sm text-gray-700">Authorize your own ChatGPT account on OpenAI’s sign-in page. Ministry sends only the event category, supported duty types, audiences, and spot counts.</p>
                {waiting && <p className="text-sm text-gray-700">After you finish in the ChatGPT tab, return here and select Check connection.</p>}
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={waiting ? secondary : primary} disabled={busy} onClick={connect}>{waiting ? "Reconnect" : "Connect ChatGPT"}</button>
                  {waiting && <button type="button" className={primary} disabled={busy} onClick={checkConnection}>Check connection</button>}
                </div>
              </div>
            ) : (
              <form onSubmit={generate} className="mt-5 space-y-4">
                <label className="block text-sm font-semibold text-gray-700">
                  What do you need for this event?
                  <textarea className={inputClass} value={description} onChange={event => setDescription(event.target.value)}
                    rows={5} maxLength={2000} required disabled={busy}
                    placeholder={'A meal called "Parish potluck" on December 20 at 7 PM. Four ministry members to set up tables and public volunteers to bring food and water.'} />
                </label>
                <p className="text-sm text-gray-600">Your description stays in Ministry. ChatGPT receives only a generic event category and a list of supported duties, audiences, and spot counts.</p>
                <div className="flex flex-wrap gap-2">
                  <button type="submit" className={primary} disabled={busy}>{busy ? "Filling form…" : "Fill event form"}</button>
                  <button type="button" className={secondary} onClick={disconnect} disabled={busy}>Disconnect ChatGPT</button>
                </div>
              </form>
            )}
          </section>
        </div>,
        document.body,
      )}
    </>
  )
}

export default MinistryEventAi
