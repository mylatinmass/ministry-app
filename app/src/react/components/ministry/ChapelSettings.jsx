import MinistryTemplates from "./MinistryTemplates"
import useSwipeBack from "../../hooks/useSwipeBack"
import { ministryFetch as fetch } from "../../utils/deviceSession"
import * as React from "react"
import {
  BellAlertIcon,
  CheckIcon,
  ExclamationTriangleIcon,
  PencilSquareIcon,
  PlusIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import { MINISTRY_SESSION_KEY } from "./MinistryLogin"
import useAccessibleDialog from "../../hooks/useAccessibleDialog"
import PrioryScheduleSettings from "./PrioryScheduleSettings"
import MinistryEvents from "./MinistryEvents"
import AddMinistryDialog from "./AddMinistryDialog"

const createRecurringEvent = { id: "add-event", label: "Create recurring event", recurringOnly: true }
const schedulingEndpoint = getFunctionEndpoint("scheduling/events")
const recurringDate = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium", timeStyle: "short", timeZone: "America/New_York",
})

const emptyObservance = {
  id: "",
  name: "",
  month: 1,
  day: 1,
  defaultTemplateId: "",
  defaultStartTime: "",
  effectiveStartYear: "",
  notes: "",
  status: "active",
}

const emptyRoom = {
  id: "",
  name: "",
  description: "",
  status: "active",
  sortOrder: 0,
}

const sections = [
  {
    title: "Chapel information",
    fields: [
      ["chapelName", "Chapel name"],
      ["publicPhone", "Public telephone", "tel"],
      ["publicEmail", "Public email", "email"],
      ["websiteUrl", "Website", "url"],
      ["streetAddress", "Street address", "textarea"],
      ["mailingAddress", "Mailing address", "textarea"],
      ["defaultEventLocation", "Default event location"],
      ["mapUrl", "Map and directions link", "url"],
      ["timeZone", "Time zone"],
    ],
  },
  {
    title: "Calendar and scheduling",
    fields: [
      ["publicCalendarUrl", "Public calendar subscription", "url"],
      ["defaultMassTemplateId", "Default Mass template", "template"],
      ["defaultEventTemplateId", "Default event template", "template"],
      ["schedulingHorizonDays", "Scheduling horizon in days", "number"],
      ["publicEventVisibility", "Default event visibility", "visibility"],
    ],
  },
  {
    title: "Communications",
    fields: [
      ["notificationSenderName", "Notification sender name"],
      ["replyToEmail", "Reply-to email", "email"],
      ["emergencyContact", "Emergency or cancellation contact"],
    ],
  },
  {
    title: "Brand and public links",
    fields: [
      ["logoUrl", "Chapel logo URL", "url"],
      ["facebookUrl", "Facebook", "url"],
      ["instagramUrl", "Instagram", "url"],
      ["youtubeUrl", "YouTube", "url"],
    ],
  },
]

const formatDate = (month, day) =>
  new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric" }).format(
    new Date(2024, Number(month) - 1, Number(day)),
  )

const Field = ({ field, value, templates, disabled, onChange }) => {
  const [name, label, type = "text"] = field
  const common =
    "mt-2 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 font-normal disabled:bg-gray-50 disabled:text-gray-500"
  let control
  if (type === "textarea") {
    control = (
      <textarea
        rows={2}
        value={value || ""}
        disabled={disabled}
        onChange={(event) => onChange(name, event.target.value)}
        className={common}
      />
    )
  } else if (type === "template") {
    control = (
      <select
        value={value || ""}
        disabled={disabled}
        onChange={(event) => onChange(name, event.target.value)}
        className={common}
      >
        <option value="">No default template</option>
        {templates.map((template) => (
          <option key={template.id} value={template.id}>
            {template.ministryName} · {template.name}
          </option>
        ))}
      </select>
    )
  } else if (type === "visibility") {
    control = (
      <select
        value={value || "public"}
        disabled={disabled}
        onChange={(event) => onChange(name, event.target.value)}
        className={common}
      >
        <option value="public">Public</option>
        <option value="private">Private</option>
      </select>
    )
  } else {
    control = (
      <input
        type={type}
        min={type === "number" ? 1 : undefined}
        max={type === "number" ? 365 : undefined}
        value={value ?? ""}
        disabled={disabled}
        onChange={(event) => onChange(name, event.target.value)}
        className={common}
      />
    )
  }
  return (
    <label className="text-sm font-semibold text-gray-700">
      {label}
      {control}
    </label>
  )
}

const ChapelSettings = ({ user, ministries }) => {
  const [data, setData] = React.useState(null)
  const [settings, setSettings] = React.useState(null)
  const [templateAction, setTemplateAction] = React.useState(null)
  const [recurringAction, setRecurringAction] = React.useState(null)
  const [series, setSeries] = React.useState(null)
  const [seriesError, setSeriesError] = React.useState("")
  const [seriesBusy, setSeriesBusy] = React.useState(false)
  const [showAddMinistry, setShowAddMinistry] = React.useState(false)
  const [editing, setEditing] = React.useState(false)
  const [observance, setObservance] = React.useState(null)
  const closeObservance = React.useCallback(() => setObservance(null), [])
  const observanceDialogRef = useAccessibleDialog(Boolean(observance), closeObservance)
  const [room, setRoom] = React.useState(null)
  const closeRoom = React.useCallback(() => setRoom(null), [])
  const roomDialogRef = useAccessibleDialog(Boolean(room), closeRoom)
  const [isSaving, setIsSaving] = React.useState(false)
  const [message, setMessage] = React.useState("")
  const [errorMessage, setErrorMessage] = React.useState("")

  const request = React.useCallback(async (options = {}, endpoint = getFunctionEndpoint("chapel-settings")) => {
    const token = window.sessionStorage.getItem(MINISTRY_SESSION_KEY)
    const response = await fetch(endpoint, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(options.headers || {}),
      },
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.message || "Unable to load chapel settings")
    return result
  }, [])

  React.useEffect(() => {
    request()
      .then((result) => {
        setData(result)
        setSettings(result.settings)
      })
      .catch((error) => setErrorMessage(error.message))
  }, [request])

  const loadRecurringSeries = React.useCallback(() => {
    setSeriesError("")
    return request({}, `${schedulingEndpoint}?recurringSeries=1`)
      .then((result) => setSeries(result.series))
      .catch((error) => setSeriesError(error.message))
  }, [request])

  React.useEffect(() => {
    void loadRecurringSeries()
  }, [loadRecurringSeries])

  const editSeries = async (eventId) => {
    setSeriesBusy(true)
    setSeriesError("")
    try {
      const event = await request({}, `${schedulingEndpoint}?eventId=${encodeURIComponent(eventId)}`)
      setRecurringAction({ ...createRecurringEvent, label: "Edit recurring event", editEvent: event })
    } catch (error) {
      setSeriesError(error.message)
    } finally {
      setSeriesBusy(false)
    }
  }

  const removeSeries = async (item) => {
    if (!window.confirm(`Remove “${item.title}” and all its upcoming occurrences? Past events will stay in the calendar history.`)) return
    setSeriesBusy(true)
    setSeriesError("")
    try {
      const result = await request({
        method: "POST",
        body: JSON.stringify({ action: "stop_recurring_series", seriesId: item.id }),
      }, schedulingEndpoint)
      setMessage(result.message)
      setSeries((current) => current.filter((entry) => entry.id !== item.id))
      window.dispatchEvent(new Event("ministry-events-updated"))
    } catch (error) {
      setSeriesError(error.message)
    } finally {
      setSeriesBusy(false)
    }
  }

  const save = async (body) => {
    setIsSaving(true)
    setMessage("")
    setErrorMessage("")
    try {
      const result = await request({
        method: "PATCH",
        body: JSON.stringify(body),
      })
      setData(result)
      setSettings(result.settings)
      setEditing(false)
      setObservance(null)
      setRoom(null)
      setMessage(result.message)
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsSaving(false)
    }
  }

  useSwipeBack(recurringAction, "section", () => {
    if (window.confirm("Leave the recurring event form and discard unsaved changes?")) setRecurringAction(null)
  })

  if (!data || !settings) {
    return (
      <div className="rounded-2xl border border-gray-100 bg-white p-8 text-center text-gray-500 shadow-sm">
        {errorMessage || "Loading chapel settings..."}
      </div>
    )
  }

  if (templateAction && ministries.length) {
    return <div className="space-y-5">
      <button type="button" className="font-semibold text-[#795535]" onClick={() => setTemplateAction(null)}>← Chapel settings</button>
      <h2 className="century-font text-3xl">Chapel templates</h2>
      <div className="flex flex-wrap gap-2">
        {[["new-template", "Create or edit"], ["duplicate", "Duplicate"], ["archive", "Archive, restore or delete"]].map(([id, label]) =>
          <button key={id} type="button" aria-pressed={templateAction === id} onClick={() => setTemplateAction(id)}
            className="rounded-lg border px-3 py-2 text-sm font-semibold aria-pressed:bg-[#896542] aria-pressed:text-white">{label}</button>)}
      </div>
      <MinistryTemplates chapel data={{ ministry: ministries[0] }} activeAction={{ id: templateAction }} />
    </div>
  }

  if (recurringAction && ministries.length) {
    const ministry = ministries.find((item) => item.id === recurringAction.editEvent?.ministry_id) || ministries[0]
    return (
      <div className="space-y-4">
        <button type="button" onClick={() => setRecurringAction(null)}
          className="min-h-10 rounded-lg px-2 text-sm font-semibold text-[#6f4f34] hover:bg-gray-50">
          Back to Chapel Settings
        </button>
        <MinistryEvents
          data={{ ministry, user }}
          ministries={ministries}
          activeAction={recurringAction}
          onSeriesSaved={(feedback) => {
            setRecurringAction(null)
            setMessage(feedback)
            void loadRecurringSeries()
          }}
        />
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <h2 className="century-font text-3xl text-gray-950">Chapel settings</h2>

      {(message || errorMessage) && (
        <p
          role={errorMessage ? "alert" : "status"}
          className={`rounded-xl border px-4 py-3 text-sm ${
            errorMessage
              ? "border-red-200 bg-red-50 text-red-700"
              : "border-green-200 bg-green-50 text-green-700"
          }`}
        >
          {errorMessage || message}
        </p>
      )}

      <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="century-font text-2xl text-gray-950">Chapel information</h3>
            <p className="mt-1 text-sm text-gray-500">
              Public information and chapel-wide defaults.
            </p>
          </div>
          {!editing ? (
            <button
              type="button"
              onClick={() => setEditing(true)}
              className="inline-flex items-center gap-2 rounded-xl border border-gray-200 px-4 py-2 text-sm font-semibold text-[#896542] hover:border-[#C1A387]"
            >
              <PencilSquareIcon className="size-5" /> Edit
            </button>
          ) : (
            <button
              type="button"
              disabled={isSaving}
              onClick={() => save({ action: "update_settings", settings })}
              className="inline-flex items-center gap-2 rounded-xl bg-[#896542] px-4 py-2 text-sm font-semibold text-white hover:bg-[#6f4f34] disabled:opacity-60"
            >
              <CheckIcon className="size-5" /> {isSaving ? "Updating..." : "Update"}
            </button>
          )}
        </div>

        <div className="mt-6 space-y-7">
          {sections.map((section, index) => (
            <div key={section.title}>
              {index > 0 && <h4 className="century-font text-xl text-gray-900">{section.title}</h4>}
              <div className="mt-3 grid gap-4 md:grid-cols-2">
                {section.fields.map((field) => (
                  <Field
                    key={field[0]}
                    field={field}
                    value={settings[field[0]]}
                    templates={data.templates}
                    disabled={!editing}
                    onChange={(name, value) =>
                      setSettings((current) => ({ ...current, [name]: value }))
                    }
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="century-font text-2xl text-gray-950">Chapel rooms</h3>
            <p className="mt-1 text-sm text-gray-500">
              Rooms listed here are available for event and appointment reservations.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setRoom({ ...emptyRoom, sortOrder: (data.rooms.length + 1) * 10 })}
            className="inline-flex items-center gap-2 rounded-xl bg-[#896542] px-4 py-2 text-sm font-semibold text-white hover:bg-[#6f4f34]"
          >
            <PlusIcon className="size-5" /> Add room
          </button>
        </div>
        <div className="mt-5 grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {data.rooms.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setRoom({ ...item })}
              className="rounded-xl border border-gray-200 p-4 text-left hover:border-[#C1A387]"
            >
              <div className="flex items-start justify-between gap-3">
                <h4 className="font-semibold text-gray-900">{item.name}</h4>
                <span className="rounded-full bg-gray-100 px-2 py-1 text-xs uppercase text-gray-500">
                  {item.status}
                </span>
              </div>
              <p className="mt-2 text-sm text-gray-500">
                {item.description || "No description added."}
              </p>
            </button>
          ))}
        </div>
      </section>

      <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="century-font text-2xl text-gray-950">Chapel observances</h3>
            <p className="mt-1 max-w-2xl text-sm leading-relaxed text-gray-500">
              Only chapel-specific fixed dates belong here. Standard feasts and movable dates continue to come from the 1962 Ordo.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setObservance({ ...emptyObservance })}
            className="inline-flex items-center gap-2 rounded-xl bg-[#896542] px-4 py-2 text-sm font-semibold text-white hover:bg-[#6f4f34]"
          >
            <PlusIcon className="size-5" /> Add observance
          </button>
        </div>

        <div className="mt-5 grid gap-3 md:grid-cols-2">
          {data.observances.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setObservance({ ...item })}
              className="rounded-xl border border-gray-200 p-4 text-left hover:border-[#C1A387]"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wide text-[#896542]">
                    {formatDate(item.month, item.day)}
                  </p>
                  <h4 className="mt-1 font-semibold text-gray-900">{item.name}</h4>
                </div>
                <span className="rounded-full bg-gray-100 px-2 py-1 text-xs uppercase text-gray-500">
                  {item.status}
                </span>
              </div>
              <p className="mt-2 text-sm leading-relaxed text-gray-500">
                {item.notes || "No notes added."}
              </p>
            </button>
          ))}
        </div>
      </section>

      <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="century-font text-2xl text-gray-950">Chapel ministries</h3>
          <button type="button" onClick={() => setShowAddMinistry(true)}
            className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-[#896542] px-4 py-2 text-sm font-semibold text-white hover:bg-[#6f4f34]">
            <PlusIcon className="size-5" /> Add ministry
          </button>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {data.ministries.map((ministry) => (
            <article key={ministry.id} className="rounded-xl border border-gray-200 p-4">
              <div className="flex items-center justify-between gap-3">
                <p className="font-semibold text-gray-900">{ministry.name}</p>
                <span className="text-xs uppercase text-gray-400">{ministry.status}</span>
              </div>
              <p className="mt-2 text-sm text-gray-500">
                {ministry.description || "No description added."}
              </p>
            </article>
          ))}
        </div>
      </section>

      <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <div>
          <h3 className="century-font text-2xl text-gray-950">Chapel templates</h3>
          <p className="mt-1 text-sm text-gray-500">Create shared event templates and choose participating ministries.</p>
        </div>
        <button type="button" disabled={!ministries.length} onClick={() => setTemplateAction("new-template")}
          className="rounded-lg bg-[#896542] px-4 py-2 font-semibold text-white disabled:opacity-50">Manage templates</button>
      </section>

      <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="century-font text-2xl text-gray-950">Recurring events</h3>
            {ministries.length === 0 && (
              <p className="mt-1 text-sm text-gray-500">Add an active ministry before creating a recurring event.</p>
            )}
          </div>
          <button type="button" onClick={() => setRecurringAction(createRecurringEvent)} disabled={ministries.length === 0 || seriesBusy}
            className="inline-flex min-h-10 items-center gap-2 rounded-xl bg-[#896542] px-4 py-2 text-sm font-semibold text-white hover:bg-[#6f4f34] disabled:opacity-50">
            <PlusIcon className="size-5" /> Create recurring event
          </button>
        </div>
        {seriesError && <p role="alert" className="mt-3 text-sm text-red-700">{seriesError}</p>}
        {series === null && !seriesError && <p role="status" className="mt-3 text-sm text-gray-500">Loading recurring events…</p>}
        {series?.length === 0 && <p className="mt-3 text-sm text-gray-500">No upcoming recurring events.</p>}
        {series?.length > 0 && (
          <ul className="mt-4 divide-y divide-gray-100 rounded-xl border border-gray-200">
            {series.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                <div>
                  <p className="font-semibold text-gray-900">{item.title || "Recurring event"}</p>
                  <p className="mt-1 text-sm text-gray-600">
                    {item.start_time ? `${recurringDate.format(new Date(item.start_time))} Eastern` : "Awaiting the next scheduled occurrence"}
                    {item.ongoing ? " · Ongoing" : " · Fixed series"}
                  </p>
                </div>
                <div className="flex gap-2">
                  <button type="button" disabled={seriesBusy || !item.event_id} onClick={() => editSeries(item.event_id)}
                    className="min-h-10 rounded-lg border border-gray-200 px-3 text-sm font-semibold text-[#6f4f34] disabled:opacity-50"
                    aria-label={`Edit ${item.title || "recurring event"}`}>Edit</button>
                  <button type="button" disabled={seriesBusy} onClick={() => removeSeries(item)}
                    className="min-h-10 rounded-lg border border-gray-200 px-3 text-sm font-semibold text-red-700 disabled:opacity-50"
                    aria-label={`Remove ${item.title || "recurring event"}`}>Remove</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <PrioryScheduleSettings />

      <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <h3 className="century-font text-2xl text-gray-950">Recent changes</h3>
        <div className="mt-4 space-y-2">
          {data.auditHistory.length ? data.auditHistory.map((entry) => (
            <div key={entry.id} className="flex flex-wrap justify-between gap-2 border-b border-gray-100 py-2 text-sm">
              <span className="text-gray-700">{entry.actorName} · {entry.summary}</span>
              <span className="text-gray-400">{new Date(entry.createdAt).toLocaleString()}</span>
            </div>
          )) : <p className="text-sm text-gray-500">No chapel-setting changes recorded yet.</p>}
        </div>
      </section>

      <section className="rounded-2xl border-2 border-red-200 bg-red-50/40 p-5 shadow-sm">
        <div className="flex items-start gap-3">
          <ExclamationTriangleIcon className="mt-0.5 size-6 shrink-0 text-red-600" />
          <div>
            <h3 className="century-font text-2xl text-red-900">Danger Zone</h3>
            <p className="mt-1 max-w-3xl text-sm leading-relaxed text-red-700">
              Chapel-wide safeguards that change where production notifications are delivered.
            </p>
          </div>
        </div>

        <div className="mt-5 rounded-2xl border border-red-200 bg-white p-4">
          <div className="flex items-start gap-3">
            <BellAlertIcon className="mt-0.5 size-5 shrink-0 text-red-600" />
            <div>
              <h4 className="font-semibold text-gray-950">Notification Settings</h4>
              <p className="mt-1 text-sm leading-relaxed text-gray-600">
                Test Mode prevents external Ministry alerts and direct messages from reaching normal recipients. New deliveries go only to the selected Super Admin profile.
              </p>
            </div>
          </div>

          {settings.notificationTestModeEnabled && (
            <div className="mt-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-900">
              TEST MODE IS ACTIVE. Production notifications are restricted to the selected testing profile.
            </div>
          )}

          <div className="mt-4 grid gap-4 md:grid-cols-[minmax(0,220px)_minmax(0,1fr)_auto] md:items-end">
            <label className="text-sm font-semibold text-gray-700">
              Test Mode
              <select
                value={settings.notificationTestModeEnabled ? "on" : "off"}
                onChange={(event) =>
                  setSettings((current) => ({
                    ...current,
                    notificationTestModeEnabled: event.target.value === "on",
                  }))
                }
                className="mt-2 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 font-normal"
              >
                <option value="off">Off</option>
                <option value="on">On</option>
              </select>
            </label>
            <label className="text-sm font-semibold text-gray-700">
              Testing profile
              <select
                value={settings.notificationTestAccountUserId || ""}
                onChange={(event) =>
                  setSettings((current) => ({
                    ...current,
                    notificationTestAccountUserId: event.target.value,
                  }))
                }
                className="mt-2 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 font-normal"
              >
                <option value="">Select a Super Admin</option>
                {data.testingProfiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}{profile.email ? ` · ${profile.email}` : ""}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              disabled={
                isSaving ||
                (settings.notificationTestModeEnabled &&
                  !settings.notificationTestAccountUserId)
              }
              onClick={() =>
                save({
                  action: "update_notification_test_mode",
                  enabled: settings.notificationTestModeEnabled,
                  targetUserId: settings.notificationTestAccountUserId,
                })
              }
              className="w-full rounded-xl bg-red-700 px-5 py-2.5 text-sm font-semibold text-white hover:bg-red-800 disabled:opacity-50 md:w-auto"
            >
              {isSaving ? "Saving..." : "Save Notification Settings"}
            </button>
          </div>
        </div>
      </section>

      {showAddMinistry && (
        <AddMinistryDialog
          onClose={() => setShowAddMinistry(false)}
          onCreated={(ministry) => {
            setData((current) => ({
              ...current,
              ministries: [...current.ministries, ministry].sort((first, second) => first.name.localeCompare(second.name)),
            }))
            setErrorMessage("")
            setMessage(`${ministry.name} added.`)
          }}
        />
      )}

      {observance && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4">
          <div
            ref={observanceDialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="chapel-observance-dialog-title"
            className="ministry-dialog-surface w-full max-w-xl rounded-2xl bg-white p-5 shadow-xl"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="chapel-observance-dialog-title" className="century-font text-2xl text-gray-950">
                  {observance.id ? "Edit observance" : "Add observance"}
                </h2>
                <p className="mt-1 text-sm text-gray-500">This is a chapel-specific exception to the standard Ordo calendar.</p>
              </div>
              <button type="button" onClick={closeObservance} className="rounded-full p-2 text-gray-500 hover:bg-gray-100" aria-label="Close observance editor">
                <XMarkIcon className="size-5" />
              </button>
            </div>
            <div className="mt-5 grid gap-4 sm:grid-cols-2">
              <label className="sm:col-span-2 text-sm font-semibold text-gray-700">
                Name
                <input value={observance.name} onChange={(event) => setObservance((current) => ({ ...current, name: event.target.value }))} className="mt-2 w-full rounded-xl border border-gray-200 px-3 py-2.5 font-normal" />
              </label>
              <label className="text-sm font-semibold text-gray-700">
                Month
                <input type="number" min="1" max="12" value={observance.month} onChange={(event) => setObservance((current) => ({ ...current, month: event.target.value }))} className="mt-2 w-full rounded-xl border border-gray-200 px-3 py-2.5 font-normal" />
              </label>
              <label className="text-sm font-semibold text-gray-700">
                Day
                <input type="number" min="1" max="31" value={observance.day} onChange={(event) => setObservance((current) => ({ ...current, day: event.target.value }))} className="mt-2 w-full rounded-xl border border-gray-200 px-3 py-2.5 font-normal" />
              </label>
              <label className="sm:col-span-2 text-sm font-semibold text-gray-700">
                Default template
                <select value={observance.defaultTemplateId} onChange={(event) => setObservance((current) => ({ ...current, defaultTemplateId: event.target.value }))} className="mt-2 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 font-normal">
                  <option value="">Choose when creating the event</option>
                  {data.templates.map((template) => <option key={template.id} value={template.id}>{template.ministryName} · {template.name}</option>)}
                </select>
              </label>
              <label className="text-sm font-semibold text-gray-700">
                Default time
                <input type="time" value={observance.defaultStartTime} onChange={(event) => setObservance((current) => ({ ...current, defaultStartTime: event.target.value }))} className="mt-2 w-full rounded-xl border border-gray-200 px-3 py-2.5 font-normal" />
              </label>
              <label className="text-sm font-semibold text-gray-700">
                Effective starting year
                <input type="number" min="1900" max="2200" value={observance.effectiveStartYear} onChange={(event) => setObservance((current) => ({ ...current, effectiveStartYear: event.target.value }))} className="mt-2 w-full rounded-xl border border-gray-200 px-3 py-2.5 font-normal" />
              </label>
              <label className="sm:col-span-2 text-sm font-semibold text-gray-700">
                Notes
                <textarea rows="3" value={observance.notes} onChange={(event) => setObservance((current) => ({ ...current, notes: event.target.value }))} className="mt-2 w-full rounded-xl border border-gray-200 px-3 py-2.5 font-normal" />
              </label>
              <label className="text-sm font-semibold text-gray-700">
                Status
                <select value={observance.status} onChange={(event) => setObservance((current) => ({ ...current, status: event.target.value }))} className="mt-2 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 font-normal">
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                </select>
              </label>
            </div>
            <button
              type="button"
              disabled={isSaving}
              onClick={() => save({ action: "save_observance", observance })}
              className="mt-5 inline-flex items-center gap-2 rounded-xl bg-[#896542] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#6f4f34] disabled:opacity-60"
            >
              <CheckIcon className="size-5" /> {isSaving ? "Updating..." : "Update observance"}
            </button>
          </div>
        </div>
      )}

      {room && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4">
          <div
            ref={roomDialogRef}
            tabIndex={-1}
            role="dialog"
            aria-modal="true"
            aria-labelledby="chapel-room-dialog-title"
            className="ministry-dialog-surface w-full max-w-xl rounded-2xl bg-white p-5 shadow-xl"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 id="chapel-room-dialog-title" className="century-font text-2xl text-gray-950">
                  {room.id ? "Edit room" : "Add room"}
                </h2>
                <p className="mt-1 text-sm text-gray-500">
                  Archived rooms disappear from new reservations while existing history remains intact.
                </p>
              </div>
              <button type="button" onClick={closeRoom} className="rounded-full p-2 text-gray-500 hover:bg-gray-100" aria-label="Close room editor">
                <XMarkIcon className="size-5" />
              </button>
            </div>
            <div className="mt-5 grid gap-4 sm:grid-cols-2">
              <label className="sm:col-span-2 text-sm font-semibold text-gray-700">
                Room name
                <input value={room.name} onChange={(event) => setRoom((current) => ({ ...current, name: event.target.value }))} className="mt-2 w-full rounded-xl border border-gray-200 px-3 py-2.5 font-normal" />
              </label>
              <label className="sm:col-span-2 text-sm font-semibold text-gray-700">
                Description
                <textarea rows="3" value={room.description} onChange={(event) => setRoom((current) => ({ ...current, description: event.target.value }))} className="mt-2 w-full rounded-xl border border-gray-200 px-3 py-2.5 font-normal" />
              </label>
              <label className="text-sm font-semibold text-gray-700">
                Display order
                <input type="number" min="0" max="10000" value={room.sortOrder} onChange={(event) => setRoom((current) => ({ ...current, sortOrder: event.target.value }))} className="mt-2 w-full rounded-xl border border-gray-200 px-3 py-2.5 font-normal" />
              </label>
              <label className="text-sm font-semibold text-gray-700">
                Status
                <select value={room.status} onChange={(event) => setRoom((current) => ({ ...current, status: event.target.value }))} className="mt-2 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 font-normal">
                  <option value="active">Active</option>
                  <option value="inactive">Inactive</option>
                </select>
              </label>
            </div>
            <div className="mt-5 flex flex-wrap gap-3">
              <button
                type="button"
                disabled={isSaving || !room.name.trim()}
                onClick={() => save({ action: "save_room", room })}
                className="inline-flex items-center gap-2 rounded-xl bg-[#896542] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#6f4f34] disabled:opacity-60"
              >
                <CheckIcon className="size-5" /> {isSaving ? "Updating..." : "Update room"}
              </button>
              {room.id && (
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => window.confirm(`Delete ${room.name} from future reservations?`) && save({ action: "archive_room", roomId: room.id })}
                  className="rounded-xl border border-red-200 px-4 py-2.5 text-sm font-semibold text-red-700 disabled:opacity-60"
                >
                  Delete room
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default ChapelSettings
