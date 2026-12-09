import * as React from "react"
import { createPortal } from "react-dom"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import useAccessibleDialog from "../../hooks/useAccessibleDialog"
import { MINISTRY_SESSION_KEY } from "./MinistryLogin"

const secondary = "rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-semibold text-[#6f4f34] hover:bg-[#fbf8f4] disabled:opacity-50"
const primary = "rounded-lg bg-[#896542] px-4 py-2 text-sm font-semibold text-white hover:bg-[#6f4f34] disabled:opacity-50"
const inputClass = "mt-1 w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900"
const eventTitles = { meal: "Ministry meal", rehearsal: "Ministry rehearsal", gathering: "Ministry gathering" }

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

const MinistryEventAi = ({ ministry, ministries, defaults, rooms, onOpenDraft, onSaved }) => {
  const [selectedMinistryId, setSelectedMinistryId] = React.useState(ministry.id)
  const selectedMinistry = ministries.find(item => item.id === selectedMinistryId) || ministry
  const [status, setStatus] = React.useState(null)
  const [open, setOpen] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [waiting, setWaiting] = React.useState(false)
  const [error, setError] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [proposal, setProposal] = React.useState(null)
  const [saved, setSaved] = React.useState(null)
  const [details, setDetails] = React.useState({})
  const close = () => {
    if (!busy) setOpen(false)
  }
  const dialogRef = useAccessibleDialog(open, close)

  React.useEffect(() => {
    const controller = new AbortController()
    aiRequest(ministry.id, null, controller.signal)
      .then(setStatus).catch(() => { if (!controller.signal.aborted) setStatus(null) })
    return () => controller.abort()
  }, [ministry.id])

  const show = () => {
    setError("")
    setSelectedMinistryId(ministry.id)
    setWaiting(false)
    setSaved(null)
    setProposal(null)
    setDescription("")
    setDetails({ ...defaults, spots: [] })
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
    setProposal(null)
  })

  const generate = (event) => {
    event.preventDefault()
    run(async () => {
      const result = await aiRequest(selectedMinistry.id, { action: "generate", description })
      setProposal(result)
      setDetails(previous => ({
        ...previous,
        title: previous.title || eventTitles[result.eventKind] || "Ministry event",
        spots: result.positions.map(position => position.spots ?? ""),
      }))
    })
  }

  const save = (event) => {
    event.preventDefault()
    run(async () => {
      const result = await aiRequest(selectedMinistry.id, {
        action: "save",
        proposal: proposal.proposal,
        title: details.title,
        eventDescription: details.eventDescription,
        location: details.location,
        startTime: new Date(details.startTime).toISOString(),
        endTime: new Date(details.endTime).toISOString(),
        roomIds: details.roomIds,
        spots: details.spots.map(Number),
      })
      setSaved(result.event)
      setDescription("")
      onSaved?.()
    })
  }

  const update = (key, value) => setDetails(previous => ({ ...previous, [key]: value }))

  if (!status?.available) return null

  return (
    <>
      <button type="button" onClick={show} className={secondary}>Use AI</button>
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
                <h3 id="ministry-ai-title" className="century-font text-2xl text-gray-900">Draft an event with ChatGPT</h3>
                {(proposal || ministries.length < 2) && <p className="mt-1 text-sm text-gray-600">{selectedMinistry.name}</p>}
              </div>
              <button type="button" onClick={close} disabled={busy} className={secondary}>Close</button>
            </div>

            {!proposal && !saved && ministries.length > 1 && (
              <label className="mt-5 block text-sm font-semibold text-gray-700">
                Ministry
                <select className={inputClass} value={selectedMinistry.id} disabled={busy || waiting}
                  onChange={event => setSelectedMinistryId(event.target.value)}>
                  {ministries.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>
            )}
            {error && <p role="alert" className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p>}

            {saved ? (
              <div className="mt-5 space-y-4">
                <p role="status" className="text-sm text-gray-700">Draft saved. You can edit and publish it when you’re ready.</p>
                <button type="button" className={primary} onClick={() => { close(); onOpenDraft?.(saved) }}>Open draft</button>
              </div>
            ) : !status.connected ? (
              <div className="mt-5 space-y-4">
                <p className="text-sm text-gray-700">Authorize your own ChatGPT account on OpenAI’s sign-in page. Ministry sends only the event category, supported duty types, audiences, and spot counts.</p>
                {waiting && <p className="text-sm text-gray-700">After you finish in the ChatGPT tab, return here and select Check connection.</p>}
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={waiting ? secondary : primary} disabled={busy} onClick={connect}>{waiting ? "Reconnect" : "Connect ChatGPT"}</button>
                  {waiting && <button type="button" className={primary} disabled={busy} onClick={checkConnection}>Check connection</button>}
                </div>
              </div>
            ) : !proposal ? (
              <form onSubmit={generate} className="mt-5 space-y-4">
                <label className="block text-sm font-semibold text-gray-700">
                  What do you need for this event?
                  <textarea className={inputClass} value={description} onChange={event => setDescription(event.target.value)}
                    rows={5} maxLength={2000} required disabled={busy}
                    placeholder="A meal with four ministry members to set up tables and public volunteers to bring food and water." />
                </label>
                <p className="text-sm text-gray-600">Your description stays in Ministry. ChatGPT receives only a generic event category and a list of supported duties, audiences, and spot counts.</p>
                <div className="flex flex-wrap gap-2">
                  <button type="submit" className={primary} disabled={busy}>{busy ? "Generating…" : "Generate draft"}</button>
                  <button type="button" className={secondary} onClick={disconnect} disabled={busy}>Disconnect ChatGPT</button>
                </div>
              </form>
            ) : (
              <form onSubmit={save} className="mt-5 space-y-4">
                <label className="block text-sm font-semibold text-gray-700">
                  Event name
                  <input className={inputClass} value={details.title} onChange={event => update("title", event.target.value)} required maxLength={250} />
                </label>
                <div className="grid gap-3 sm:grid-cols-2">
                  {[["startTime", "Start"], ["endTime", "End"]].map(([key, label]) => (
                    <label key={key} className="block min-w-0 text-sm font-semibold text-gray-700">
                      {label}
                      <input type="datetime-local" className={inputClass} value={details[key]} onChange={event => update(key, event.target.value)} required />
                    </label>
                  ))}
                </div>
                <label className="block text-sm font-semibold text-gray-700">
                  Location
                  <input className={inputClass} value={details.roomIds.length ? "Our Chapel" : details.location}
                    onChange={event => update("location", event.target.value)} maxLength={500} disabled={Boolean(details.roomIds.length)} />
                </label>
                <label className="block text-sm font-semibold text-gray-700">
                  Event description <span className="font-normal text-gray-600">(optional)</span>
                  <textarea className={inputClass} rows={2} maxLength={5000} value={details.eventDescription}
                    onChange={event => update("eventDescription", event.target.value)} />
                </label>
                {!!rooms.length && <fieldset className="rounded-lg border border-gray-200 p-3">
                  <legend className="px-1 text-sm font-semibold text-gray-700">Chapel rooms</legend>
                  <div className="flex flex-wrap gap-3">
                    {rooms.map(room => (
                      <label key={room.id} className="flex items-center gap-2 text-sm text-gray-700">
                        <input type="checkbox" className="accent-[#896542]" checked={details.roomIds.includes(room.id)} onChange={event => {
                          update("roomIds", event.target.checked
                            ? [...details.roomIds, room.id] : details.roomIds.filter(id => id !== room.id))
                        }} />
                        {room.name}
                      </label>
                    ))}
                  </div>
                </fieldset>}
                <div className="rounded-lg border border-gray-200">
                  {proposal.positions.map((position, index) => (
                    <div key={`${position.kind}-${position.audience}`} className="flex items-center justify-between gap-3 border-b border-gray-100 p-3 last:border-b-0">
                      <div>
                        <p className="text-sm font-semibold text-gray-900">{position.name}</p>
                        <p className="text-xs text-gray-600">{position.audience === "public" ? "Public volunteers" : `${selectedMinistry.name} members`}</p>
                      </div>
                      <label className="w-20 text-xs font-semibold text-gray-700">
                        Spots
                        <input type="number" min={1} max={100} step={1} required className={inputClass} value={details.spots[index]}
                          onChange={event => update("spots", details.spots.map((value, item) => item === index ? event.target.value : value))} />
                      </label>
                    </div>
                  ))}
                </div>
                <p className="text-sm text-gray-600">Review the duties and add any missing details in the event editor before publishing.</p>
                <div className="flex flex-wrap gap-2">
                  <button type="submit" className={primary} disabled={busy}>{busy ? "Saving…" : "Save draft"}</button>
                  <button type="button" className={secondary} onClick={() => { setProposal(null); setError("") }} disabled={busy}>Edit description</button>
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
