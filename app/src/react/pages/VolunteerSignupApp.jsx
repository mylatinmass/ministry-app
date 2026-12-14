import * as React from "react"
import Layout from "../components/Layout"
import Seo from "../components/Seo"
import getFunctionEndpoint from "../utils/getFunctionEndpoint"

const initialForm = {
  responsibilityIds: [],
  name: "",
  email: "",
  phone: "",
  website: "",
}

const formatDateTime = (value) =>
  new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(value))

const VolunteerSignupApp = ({ code }) => {
  const [event, setEvent] = React.useState(null)
  const [form, setForm] = React.useState(initialForm)
  const [status, setStatus] = React.useState("loading")
  const [feedback, setFeedback] = React.useState("")

  React.useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const url = new URL(getFunctionEndpoint("volunteer-signup"), window.location.origin)
        url.searchParams.set("code", code)
        const response = await fetch(url)
        const result = await response.json()
        if (!response.ok) throw new Error(result.message || "Volunteer signup unavailable")
        if (!active) return
        setEvent(result)
        setForm({
          ...initialForm,
          responsibilityIds: result.responsibilities.length === 1 ? [result.responsibilities[0].id] : [],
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
              <p className="mt-3 font-semibold text-gray-800">{formatDateTime(event.startTime)}</p>
              {event.location && <p className="mt-1 text-sm text-gray-600">{event.location}</p>}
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
                <fieldset disabled={status === "submitting"}>
                  <legend className="century-font text-2xl text-gray-950">Choose your tasks</legend>
                  <p className="mt-1 text-sm text-gray-600">Select as many tasks as you’d like.</p>
                  <div className="mt-4 divide-y divide-gray-100 rounded-xl border border-gray-200">
                    {event.responsibilities.map((responsibility) => {
                      const selected = form.responsibilityIds.includes(responsibility.id)
                      return (
                        <label
                          key={responsibility.id}
                          className="flex cursor-pointer items-center justify-between gap-4 px-4 py-3"
                        >
                          <span className="min-w-0">
                            <span className="block font-semibold text-gray-900">{responsibility.name}</span>
                            {responsibility.description && <span className="mt-1 block text-sm text-gray-600">{responsibility.description}</span>}
                            {!responsibility.unlimitedCapacity && <span className="mt-1 block text-sm text-gray-600">{responsibility.availableSlots} {responsibility.availableSlots === 1 ? "spot" : "spots"} left</span>}
                          </span>
                          <span className="relative flex min-h-11 shrink-0 items-center">
                            <input
                              type="checkbox"
                              role="switch"
                              aria-label={responsibility.name}
                              checked={selected}
                              onChange={(change) => {
                                const checked = change.target.checked
                                setForm((current) => ({
                                  ...current,
                                  responsibilityIds: checked
                                    ? [...current.responsibilityIds, responsibility.id]
                                    : current.responsibilityIds.filter((id) => id !== responsibility.id),
                                }))
                              }}
                              className="peer sr-only"
                            />
                            <span aria-hidden="true" className="h-6 w-11 rounded-full bg-gray-300 transition-colors peer-checked:bg-[#9b6034] peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[#896542]" />
                            <span aria-hidden="true" className="pointer-events-none absolute left-0.5 size-5 rounded-full bg-white shadow transition-transform peer-checked:translate-x-5" />
                          </span>
                        </label>
                      )
                    })}
                  </div>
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
