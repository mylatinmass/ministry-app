import TransferRequest from "./TransferRequest"
import RejectRequest from "./RejectRequest"
import { ministryFetch as fetch } from "../../utils/deviceSession"
import * as React from "react"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import { MINISTRY_SESSION_KEY } from "./MinistryLogin"

const fetchRequests = async (query, options = {}) => {
  const endpoint = getFunctionEndpoint("ministry-members")
  const response = await fetch(query ? `${endpoint}?accessRequests=${query}` : endpoint, {
    ...options,
    headers: {
      Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
      "Content-Type": "application/json",
    },
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.message)
  return result
}

export const usePendingAccessCount = () => {
  const [count, setCount] = React.useState(0)
  React.useEffect(() => {
    let cancelled = false
    const load = () => fetchRequests("count")
      .then((result) => { if (!cancelled) setCount(result.count) })
      .catch(() => {})
    load()
    const timer = window.setInterval(load, 60_000)
    window.addEventListener("focus", load)
    window.addEventListener("ministry-events-updated", load)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      window.removeEventListener("focus", load)
      window.removeEventListener("ministry-events-updated", load)
    }
  }, [])
  return count
}

export const PendingAccessBadge = ({ count }) => count > 0 && (
  <span aria-label={`${count} pending member approvals`} className="ml-auto rounded-full bg-red-600 px-2 py-0.5 text-xs font-bold text-white">
    {count}
  </span>
)

const AccessRequestRow = ({ request, ministries, pending, onReview }) => {
  const [ministryId, setMinistryId] = React.useState(() =>
    request.ministries.some((ministry) => ministry.id === request.ministryId)
      ? request.ministryId
      : request.ministries.length === 1 ? request.ministries[0].id : "",
  )
  return (
    <article className="rounded-xl border border-gray-200 bg-white p-4">
      <p className="font-semibold">{request.firstName} {request.lastName}</p>
      <p className="mt-1 text-sm text-gray-600">{request.ministryName || request.eventTitle || "General access request"}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {!request.fixedMinistry && request.ministries.length > 0 && (
          <select aria-label="Ministry to approve for" className="rounded-lg border border-gray-300 px-3 py-2 text-sm" value={ministryId} onChange={(event) => setMinistryId(event.target.value)}>
            <option value="">Choose a ministry</option>
            {request.ministries.map((ministry) => <option key={ministry.id} value={ministry.id}>{ministry.name}</option>)}
          </select>
        )}
        <button type="button" disabled={pending || !ministryId} className="rounded-lg bg-[#896542] px-3 py-2 text-sm font-semibold text-white disabled:opacity-50" onClick={() => onReview(request.id, "approve_access_request", ministryId)}>{request.hasExistingAccount ? "Approve membership" : "Approve and send invitation"}</button>
        <TransferRequest ministries={ministries} currentId={request.fixedMinistry ? request.ministryId : undefined}
          disabled={pending} onTransfer={id => onReview(request.id, "transfer_access_request", id)} />
        <RejectRequest name={`${request.firstName} ${request.lastName}`} disabled={pending} onReject={reason => onReview(request.id, "decline_access_request", undefined, reason)} />
      </div>
    </article>
  )
}

export default function MinistryAccessRequests({ count }) {
  const [ministries, setMinistries] = React.useState([])
  const [requests, setRequests] = React.useState([])
  const [pendingId, setPendingId] = React.useState(null)
  const [error, setError] = React.useState("")
  const [message, setMessage] = React.useState("")
  React.useEffect(() => {
    let cancelled = false
    fetchRequests("true").then((result) => {
      if (!cancelled) { setRequests(result.requests); setMinistries(result.transferMinistries || []) }
    }).catch((error) => {
      if (!cancelled) setError(error.message)
    })
    return () => { cancelled = true }
  }, [count])

  const review = async (requestId, action, ministryId, reason) => {
    setPendingId(requestId)
    setError("")
    setMessage("")
    try {
      const result = await fetchRequests("", {
        method: "PATCH",
        body: JSON.stringify({ requestId, action, ministryId, reason, revision: requests.find(item => item.id === requestId)?.revision }),
      })
      setRequests((current) => current.filter((request) => request.id !== requestId))
      setMessage(result.message)
      window.dispatchEvent(new Event("ministry-events-updated"))
    } catch (error) {
      setError(error.message)
    } finally {
      setPendingId(null)
    }
  }

  if (!requests.length && !error && !message) return null
  return (
    <section className="mb-6 space-y-3" aria-label="Ministry app access requests">
      <h2 className="century-font text-2xl">Access requests</h2>
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="text-sm text-green-800">{message}</p>}
      {requests.map((request) => (
        <AccessRequestRow ministries={ministries} key={request.id + request.revision} request={request} pending={Boolean(pendingId)} onReview={review} />
      ))}
    </section>
  )
}
