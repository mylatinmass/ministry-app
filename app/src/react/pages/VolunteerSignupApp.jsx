import { restoreSession } from "../utils/deviceSession"
import { ministryFetch as fetch } from "../utils/deviceSession"
import useVolunteerToggles from "../components/ministry/useVolunteerToggles"
import VolunteerEventInfo from "../components/ministry/VolunteerEventInfo"
import * as React from "react"
import Layout from "../components/Layout"
import Seo from "../components/Seo"
import getFunctionEndpoint from "../utils/getFunctionEndpoint"
import VolunteerTaskList from "../components/ministry/VolunteerTaskList"
import { MINISTRY_SESSION_KEY } from "../components/ministry/MinistryLogin"

const initialForm = {
  responsibilityIds: [],
  name: "",
  email: "",
  phone: "",
  website: "",
}

const VolunteerSignupApp = ({ code }) => {
  const [event, setEvent] = React.useState(null)
  const [form, setForm] = React.useState(initialForm)
  const [status, setStatus] = React.useState("loading")
  const [feedback, setFeedback] = React.useState("")
  const signupHeaders = () => {
    const token = window.sessionStorage.getItem(MINISTRY_SESSION_KEY)
    return token ? { Authorization: `Bearer ${token}` } : {}
  }
  const { toggle: toggleMemberTask, optimistic } = useVolunteerToggles(
    code,
    async (task, selected) => {
      setFeedback("")
      const response = await fetch(getFunctionEndpoint("volunteer-signup"), {
        method: "PATCH",
        headers: { "Content-Type": "application/json", ...signupHeaders() },
        body: JSON.stringify({ code, responsibilityId: task.id, ...task.signupDetails, selected }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to update signup")
      if (selected && task.approvalRequired) setFeedback(result.message)
    },
    async () => {
      const url = new URL(getFunctionEndpoint("volunteer-signup"), window.location.origin)
      url.searchParams.set("code", code)
      const refreshed = await fetch(url, { headers: signupHeaders() })
      if (!refreshed.ok) throw new Error("Unable to refresh volunteer tasks")
      setEvent(await refreshed.json())
      window.dispatchEvent(new Event("ministry-events-updated"))
    },
    (error) => {
      if (error) {
        setFeedback(error)
        setStatus("error-submit")
      }
    },
  )

  React.useEffect(() => {
    let active = true
    const load = async () => {
      try {
        await restoreSession()
        const url = new URL(getFunctionEndpoint("volunteer-signup"), window.location.origin)
        url.searchParams.set("code", code)
        const response = await fetch(url, { headers: signupHeaders() })
        const result = await response.json()
        if (!response.ok) throw new Error(result.message || "Volunteer signup unavailable")
        if (!active) return
        setEvent(result)
        setForm({
          ...initialForm,
          responsibilityIds: result.responsibilities.length === 1 && result.responsibilities[0].availableSlots !== 0 ? [result.responsibilities[0].id] : [],
        })
        setStatus("ready")
      } catch (error) {
        if (!active) return
        setFeedback(error.message)
        setStatus("error")
      }
    }
    load()
    return () => {
      active = false
    }
  }, [code])

  const updateField = (event) => {
    const { name, value } = event.target
    setForm((current) => ({ ...current, [name]: value }))
  }

  const submit = async (submitEvent) => {
    submitEvent.preventDefault()
    if (!form.responsibilityIds.length || status === "submitting") return
    setStatus("submitting")
    setFeedback("")
    try {
      const response = await fetch(getFunctionEndpoint("volunteer-signup"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, ...form, termsAccepted: true }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to sign up")
      setFeedback(result.message)
      setStatus("success")
    } catch (error) {
      setFeedback(error.message)
      setStatus("error-submit")
    }
  }

  return (
    <Layout robots="noindex,nofollow">
      <Seo title="Volunteer Signup | My Latin Mass" description="Sign up to volunteer for a chapel event." />
      <main className="mx-auto my-10 w-11/12 max-w-2xl">
        {status === "loading" ? (
          <p className="py-20 text-center text-gray-500">Loading volunteer signup...</p>
        ) : status === "error" ? (
          <section className="rounded-2xl border border-amber-200 bg-amber-50 p-8 text-center">
            <h1 className="century-font text-3xl text-[#6f4f34]">Volunteer signup unavailable</h1>
            <p role="alert" className="mt-3 text-amber-800">{feedback}</p>
          </section>
        ) : (
          <section className="overflow-hidden rounded-2xl border border-gray-100 bg-white shadow-sm">
            <header className="bg-[#fbf8f4] p-6 sm:p-9">
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-[#896542]">{event.ministryName}</p>
              <h1 className="mt-2 century-font text-4xl text-[#6f4f34]">{event.title}</h1>
              <VolunteerEventInfo notes={event.notes} start={new Date(event.startTime)} end={new Date(event.endTime)} location={event.location} roomNames={event.roomNames} />
              {event.description && <p className="mt-4 text-sm leading-relaxed text-gray-600">{event.description}</p>}
            </header>

            {status === "success" ? (
              <div className="p-8 text-center sm:p-10">
                <div className="rounded-xl border border-green-200 bg-green-50 p-5 text-green-800">
                  <p role="status" className="font-semibold">{feedback}</p>
                </div>
              </div>
            ) : event.responsibilities.length ? (
              <form onSubmit={submit} className="p-6 sm:p-9">
                {event.signedIn ? (
                  <>
                    <VolunteerTaskList
                      roster={event.responsibilities}
                      tasks={event.responsibilities.map((task) => optimistic({
                        ...task,
                        disabled: task.disabled || (!task.selected && !task.unlimitedCapacity && task.availableSlots === 0),
                      }))}
                      onToggle={toggleMemberTask}
                    />
                    {feedback && <p role={status === "error-submit" ? "alert" : "status"} className="mt-3 text-sm">{feedback}</p>}
                  </>
                ) : <>
                <fieldset disabled={status === "submitting"}>
                  <legend className="century-font text-2xl text-gray-950">Choose your tasks</legend>
                  <p className="mt-1 text-sm text-gray-600">Select as many tasks as you’d like.</p>
                  <VolunteerTaskList details={form.details} onDetails={details => setForm(current => ({ ...current, details }))}
                    tasks={event.responsibilities.map((task) => ({ ...task, disabled: task.availableSlots === 0, selected: form.responsibilityIds.includes(task.id) }))} onToggle={(task) => setForm((current) => ({ ...current, responsibilityIds: current.responsibilityIds.includes(task.id) ? current.responsibilityIds.filter((id) => id !== task.id) : [...current.responsibilityIds, task.id] }))} />
                </fieldset>
                <fieldset disabled={status === "submitting"} className="mt-6 space-y-4">
                  <label className="block text-sm font-semibold text-gray-700">Full name<input name="name" value={form.name} onChange={updateField} required autoComplete="name" maxLength={200} className="mt-2 h-12 w-full rounded-xl border border-gray-200 px-3 font-normal" /></label>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <label className="text-sm font-semibold text-gray-700">Phone<input name="phone" type="tel" value={form.phone} onChange={updateField} required autoComplete="tel" maxLength={50} className="mt-2 h-12 w-full rounded-xl border border-gray-200 px-3 font-normal" /></label>
                    <label className="text-sm font-semibold text-gray-700">Email <span className="font-normal">(optional)</span><input name="email" type="email" value={form.email} onChange={updateField} autoComplete="email" maxLength={320} className="mt-2 h-12 w-full rounded-xl border border-gray-200 px-3 font-normal" /></label>
                  </div>
                </fieldset>
                <label className="absolute -left-[10000px]" aria-hidden="true">Website<input name="website" value={form.website} onChange={updateField} tabIndex={-1} autoComplete="off" /></label>
                <p className="mt-5 text-sm text-gray-600">By volunteering, you agree to share your contact information with the event organizer.</p>
                <button type="submit" disabled={status === "submitting" || !form.responsibilityIds.length} className="mt-3 w-full rounded-xl bg-[#896542] px-5 py-3 font-semibold uppercase text-white disabled:opacity-60">{status === "submitting" ? "Submitting…" : "Volunteer"}</button>
                {status === "error-submit" && <p role="alert" className="mt-3 text-center text-sm text-red-700">{feedback}</p>}
                </>}
              </form>
            ) : (
              <p className="p-8 text-center text-gray-600">All volunteer assignments for this event are currently filled.</p>
            )}
          </section>
        )}
      </main>
    </Layout>
  )
}

export default VolunteerSignupApp
