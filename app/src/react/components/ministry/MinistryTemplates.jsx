import { attendanceMode, changeAttendanceMode } from "../../utils/attendanceMode"
import useSwipeBack from "../../hooks/useSwipeBack"
import VolunteerFields from "./VolunteerFields"
import { ministryFetch as fetch } from "../../utils/deviceSession"
import * as React from "react"
import {
  ArchiveBoxIcon,
  CheckIcon,
  DocumentDuplicateIcon,
  PencilSquareIcon,
  PlusIcon,
  TrashIcon,
} from "@heroicons/react/24/outline"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import { MINISTRY_SESSION_KEY } from "./MinistryLogin"
import { MinistryCardGridSkeleton } from "./MinistryLoadingSkeleton"

const emptyResponsibility = (ministryId = "") => ({
  clientId:
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`,
  ministryId,
  name: "",
  description: "",
  responsibilityType: "position",
  assignmentMode: "standard",
  quantityNeeded: 1,
  approvalRequired: false,
  substitutionAllowed: true,
  isRequired: false,
  requiredLevelId: "",
  requiredGroupId: "",
  relativeStartMinutes: 0,
  instructions: "",
})

const initialForm = (ministryId) => ({
  templateId: "",
  name: "",
  description: "",
  coordinatorMinistryId: ministryId,
  participationType: "members",
  ministries: [
    {
      ministryId,
      isRequired: true,
      instructions: "",
      groupIds: [],
    },
  ],
  responsibilities: [],
})

const requestHeaders = () => ({
  "Content-Type": "application/json",
  Authorization: `Bearer ${window.sessionStorage.getItem(
    MINISTRY_SESSION_KEY,
  )}`,
})

const MinistryTemplates = ({ data, activeAction, onTemplateCreated, chapel = false }) => {
  const [library, setLibrary] = React.useState({
    templates: [],
    ministries: [],
    levels: [],
  })
  const [form, setForm] = React.useState(() =>
    initialForm(data.ministry.id),
  )
  const [isLoading, setIsLoading] = React.useState(true)
  const [isSaving, setIsSaving] = React.useState(false)
  const [message, setMessage] = React.useState("")
  const [errorMessage, setErrorMessage] = React.useState("")
  const [levelErrors, setLevelErrors] = React.useState({})
  const [editingMinistryId, setEditingMinistryId] = React.useState("")
  const [pendingTemplateImpact, setPendingTemplateImpact] =
    React.useState(null)

  const endpoint = React.useMemo(() => {
    if (typeof window === "undefined") return ""
    const url = new URL(
      getFunctionEndpoint("scheduling/templates"),
      window.location.origin,
    )
    url.searchParams.set("ministryId", data.ministry.id)
    if (chapel) url.searchParams.set("scope", "chapel")
    return url.toString()
  }, [data.ministry.id, chapel])

  const loadTemplates = React.useCallback(async () => {
    if (!endpoint) return
    setIsLoading(true)
    setErrorMessage("")
    try {
      const response = await fetch(endpoint, {
        headers: requestHeaders(),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to load templates")
      }
      setLibrary(result)
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsLoading(false)
    }
  }, [endpoint])

  React.useEffect(() => {
    loadTemplates()
  }, [loadTemplates])

  React.useEffect(() => {
    setPendingTemplateImpact(null)
  }, [form])

  React.useEffect(() => {
    if (activeAction.id === "new-template" && !form.templateId) {
      setForm(initialForm(data.ministry.id))
      setEditingMinistryId("")
    }
  }, [activeAction.id, data.ministry.id])

  const updateField = (field, value) =>
    setForm((current) => ({ ...current, [field]: value }))

  const toggleMinistry = (ministryId) => {
    if (ministryId === form.coordinatorMinistryId) return
    setForm((current) => {
      const selected = current.ministries.some(
        (block) => block.ministryId === ministryId,
      )
      return {
        ...current,
        ministries: selected
          ? current.ministries.filter(
              (block) => block.ministryId !== ministryId,
            )
          : [
              ...current.ministries,
              { ministryId, isRequired: true, instructions: "", groupIds: [] },
            ],
        responsibilities: selected
          ? current.responsibilities.filter(
              (responsibility) =>
                responsibility.ministryId !== ministryId,
            )
          : current.responsibilities,
      }
    })
  }

  const updateBlock = (ministryId, field, value) =>
    setForm((current) => ({
      ...current,
      ministries: current.ministries.map((block) =>
        block.ministryId === ministryId
          ? { ...block, [field]: value }
          : block,
      ),
    }))

  const addResponsibility = (ministryId) =>
    setForm((current) => ({
      ...current,
      responsibilities: [
        ...current.responsibilities,
        emptyResponsibility(ministryId),
      ],
    }))

  const updateResponsibility = (clientId, field, value) => {
    if (field === "requiredLevelId") {
      setLevelErrors((current) => {
        const next = { ...current }
        delete next[clientId]
        return next
      })
    }
    setForm((current) => ({
      ...current,
      responsibilities: current.responsibilities.map((responsibility) =>
        responsibility.clientId === clientId
          ? field === "assignmentMode"
            ? changeAttendanceMode(responsibility, value)
            : { ...responsibility, [field]: value }
          : responsibility,
      ),
    }))
  }

  const changeResponsibilityMinistry = (clientId, ministryId) => {
    setLevelErrors((current) => {
      const next = { ...current }
      delete next[clientId]
      return next
    })
    setForm((current) => ({
      ...current,
      ministries: current.ministries.some(
        (block) => block.ministryId === ministryId,
      )
        ? current.ministries
        : [
            ...current.ministries,
            { ministryId, isRequired: true, instructions: "", groupIds: [] },
          ],
      responsibilities: current.responsibilities.map((responsibility) =>
        responsibility.clientId === clientId
          ? {
              ...responsibility,
              ministryId,
              requiredLevelId: "",
              requiredGroupId: "",
            }
          : responsibility,
      ),
    }))
  }

  const removeResponsibility = (clientId) =>
    setForm((current) => ({
      ...current,
      responsibilities: current.responsibilities.filter(
        (responsibility) => responsibility.clientId !== clientId,
      ),
    }))

  const editTemplate = (template) => {
    setMessage("")
    setErrorMessage("")
    setLevelErrors({})
    setEditingMinistryId(
      template.canEditTemplate
        ? ""
        : template.editableMinistryIds?.includes(data.ministry.id)
          ? data.ministry.id
          : template.editableMinistryIds?.[0] || "",
    )
    setForm({
      templateId: template.id,
      name: template.name,
      description: template.description || "",
      coordinatorMinistryId: template.coordinatorMinistryId,
      participationType: template.participationType,
      ministries: template.ministries.map((block) => ({
        ministryId: block.ministryId,
        isRequired: block.isRequired,
        instructions: block.instructions || "",
        groupIds: block.groupIds || [],
      })),
      responsibilities: template.responsibilities.map(
        (responsibility) => ({
          ...responsibility,
          clientId: responsibility.id,
        }),
      ),
    })
  }

  const persistTemplate = async (
    payload,
    confirmedTemplateImpact = "",
  ) => {
    setIsSaving(true)
    setErrorMessage("")
    try {
      const response = await fetch(
        endpoint,
        {
          method: form.templateId ? "PATCH" : "POST",
          headers: requestHeaders(),
          body: JSON.stringify({
            ...payload,
            ...(confirmedTemplateImpact
              ? {
                  confirmAssignmentCancellations: true,
                  confirmedTemplateImpact,
                }
              : {}),
          }),
        },
      )
      const result = await response.json()
      if (!response.ok) {
        if (result.templateImpact) {
          setPendingTemplateImpact({
            impact: result.templateImpact,
            payload,
          })
          return
        }
        throw new Error(result.message || "Unable to save template")
      }
      if (!form.templateId && onTemplateCreated) {
        onTemplateCreated(result.templateId, form.name)
        return
      }
      const affected = Number(result.affectedEventCount || 0)
      const cancelled = Number(result.cancelledAssignmentCount || 0)
      setMessage(
        form.templateId
          ? `Template updated and applied to ${affected} future ${
              affected === 1 ? "event" : "events"
            }.${
              cancelled
                ? ` ${cancelled} ${
                    cancelled === 1 ? "assignment was" : "assignments were"
                  } cancelled.`
                : ""
            }`
          : "Template created.",
      )
      setPendingTemplateImpact(null)
      setForm(initialForm(data.ministry.id))
      setEditingMinistryId("")
      await loadTemplates()
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsSaving(false)
    }
  }

  const submitTemplate = async (event) => {
    event.preventDefault()
    setMessage("")
    setErrorMessage("")

    const editableResponsibilities = editingMinistryId
      ? form.responsibilities.filter(
          (responsibility) =>
            responsibility.ministryId === editingMinistryId,
        )
      : form.responsibilities
    const nextLevelErrors = editableResponsibilities.reduce(
      (errors, responsibility) => {
        if (!responsibility.requiredLevelId) return errors
        const selectedLevel = library.levels.find(
          (level) => level.id === responsibility.requiredLevelId,
        )
        if (
          !selectedLevel ||
          selectedLevel.ministryId !== responsibility.ministryId
        ) {
          const ministry = library.ministries.find(
            (item) => item.id === responsibility.ministryId,
          )
          errors[responsibility.clientId] = `${
            responsibility.name || "This responsibility"
          } has an unavailable level. Choose a level from ${
            ministry?.name || "this ministry"
          }, or choose No level required.`
        }
        return errors
      },
      {},
    )

    if (Object.keys(nextLevelErrors).length) {
      setLevelErrors(nextLevelErrors)
      setErrorMessage(
        Object.keys(nextLevelErrors).length === 1
          ? "One required level needs your attention. The field is highlighted below."
          : `${Object.keys(nextLevelErrors).length} required levels need your attention. The fields are highlighted below.`,
      )
      window.requestAnimationFrame(() => {
        const firstError = document.querySelector("[data-level-error='true']")
        firstError?.scrollIntoView({ behavior: "smooth", block: "center" })
        firstError?.querySelector("select")?.focus({ preventScroll: true })
      })
      return
    }

    setLevelErrors({})
    const payload = editingMinistryId
      ? {
          action: "update_ministry_block",
          templateId: form.templateId,
          ministryId: editingMinistryId,
          block: form.ministries.find(
            (block) => block.ministryId === editingMinistryId,
          ),
          responsibilities: editableResponsibilities,
        }
      : form

    if (!form.templateId) {
      await persistTemplate(payload)
      return
    }

    setIsSaving(true)
    try {
      const response = await fetch(
        endpoint,
        {
          method: "POST",
          headers: requestHeaders(),
          body: JSON.stringify({ ...payload, action: "preview_update" }),
        },
      )
      const impact = await response.json()
      if (!response.ok) {
        throw new Error(impact.message || "Unable to preview template update")
      }
      if (impact.cancelledAssignmentCount > 0) {
        setPendingTemplateImpact({ impact, payload })
        return
      }
      await persistTemplate(payload)
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsSaving(false)
    }
  }

  const promoteTemplate = async (template) => {
    if (form.templateId === template.id && !window.confirm("Move the saved template and discard any unsaved edits?")) return
    if (form.templateId !== template.id && !window.confirm(`Move “${template.name}” to Chapel Settings? Existing events will stay linked. Your ministry will still manage its section.`)) return
    setIsSaving(true)
    setErrorMessage("")
    setMessage("")
    try {
      const response = await fetch(endpoint, {
        method: "PATCH",
        headers: requestHeaders(),
        body: JSON.stringify({ action: "promote_to_chapel", templateId: template.id }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to move template")
      if (form.templateId === template.id) {
        setForm(initialForm(data.ministry.id))
        setEditingMinistryId("")
      }
      setMessage(result.message)
      await loadTemplates()
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsSaving(false)
    }
  }

  const duplicateTemplate = async (template) => {
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(
        endpoint,
        {
          method: "POST",
          headers: requestHeaders(),
          body: JSON.stringify({
            ...template,
            action: "duplicate",
            name: `${template.name} Copy`,
          }),
        },
      )
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to duplicate template")
      }
      setMessage("Template duplicated.")
      await loadTemplates()
    } catch (error) {
      setErrorMessage(error.message)
    }
  }

  const manageTemplate = async (template, status) => {
    const deleting = status === "delete"
    if (deleting && !window.confirm(
      `Permanently delete “${template.name}” and its version history? This cannot be undone.`,
    )) return
    setIsSaving(true)
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(
        endpoint,
        {
          method: "PATCH",
          headers: requestHeaders(),
          body: JSON.stringify({
            action: deleting ? "delete_template" : "set_status",
            templateId: template.id,
            status: deleting ? undefined : status,
          }),
        },
      )
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to update template")
      }
      if (form.templateId === template.id && status !== "active") {
        setForm(initialForm(data.ministry.id))
        setEditingMinistryId("")
      }
      setMessage(deleting ? "Template deleted." : status === "archived" ? "Template archived." : "Template restored.")
      await loadTemplates()
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsSaving(false)
    }
  }

  const ministryName = (ministryId) =>
    library.ministries.find((ministry) => ministry.id === ministryId)?.name ||
    "Ministry"

  const editingTemplate = activeAction.id === "new-template" &&
    (form.templateId || form.name || form.description || form.responsibilities.length)
  useSwipeBack(pendingTemplateImpact || editingTemplate, "editor", () => {
    if (isSaving) return
    if (pendingTemplateImpact) return setPendingTemplateImpact(null)
    if (!window.confirm("Leave the template and discard unsaved changes?")) return
    setForm(initialForm(data.ministry.id))
    setEditingMinistryId("")
  })

  if (isLoading) {
    return <MinistryCardGridSkeleton label="Loading ministry templates" />
  }

  const actionIsLibrary = ["duplicate", "archive"].includes(activeAction.id)

  return (
    <div className="space-y-6">
      {(message || errorMessage) && (
        <div
          role={errorMessage ? "alert" : "status"}
          className={`rounded-xl border px-4 py-3 text-sm ${
            errorMessage
              ? "border-red-200 bg-red-50 text-red-700"
              : "border-green-200 bg-green-50 text-green-800"
          }`}
        >
          {errorMessage || message}
        </div>
      )}

      {pendingTemplateImpact && (
        <section className="rounded-2xl border border-amber-300 bg-amber-50 p-5 text-sm text-amber-950">
          <h3 className="font-semibold">Confirm assignment cancellations</h3>
          <p className="mt-2">
            This update changes or removes {pendingTemplateImpact.impact.removedPositionCount}{" "}
            position{pendingTemplateImpact.impact.removedPositionCount === 1 ? "" : "s"}{" "}
            and will cancel {pendingTemplateImpact.impact.cancelledAssignmentCount}{" "}
            active assignment{pendingTemplateImpact.impact.cancelledAssignmentCount === 1 ? "" : "s"}{" "}
            across {pendingTemplateImpact.impact.affectedEventCount} future event{pendingTemplateImpact.impact.affectedEventCount === 1 ? "" : "s"}.
          </p>
          <div className="mt-4 max-h-64 space-y-3 overflow-y-auto rounded-xl border border-amber-200 bg-white p-3">
            {pendingTemplateImpact.impact.removedPositions
              .filter((position) => position.assignments.length > 0)
              .map((position) => (
                <div key={position.responsibilityId}>
                  <p className="font-semibold text-gray-900">
                    {position.eventTitle} · {new Intl.DateTimeFormat("en-US", {
                      weekday: "short",
                      month: "short",
                      day: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    }).format(new Date(position.eventStartTime))}
                  </p>
                  <p className="text-gray-700">
                    {position.responsibilityName}: {position.assignments
                      .map((assignment) => assignment.memberName)
                      .join(", ")}
                  </p>
                </div>
              ))}
          </div>
          <p className="mt-3 text-xs text-amber-800">
            The positions and assignments will be marked cancelled, their history retained, and affected members and administrators notified.
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() =>
                persistTemplate(
                  pendingTemplateImpact.payload,
                  pendingTemplateImpact.impact.fingerprint,
                )
              }
              disabled={isSaving}
              className="rounded-lg bg-amber-700 px-4 py-2 font-semibold text-white disabled:opacity-50"
            >
              {isSaving ? "Updating..." : "Confirm and update template"}
            </button>
            <button
              type="button"
              onClick={() => setPendingTemplateImpact(null)}
              disabled={isSaving}
              className="rounded-lg border border-amber-300 bg-white px-4 py-2 font-semibold text-amber-900"
            >
              Keep editing
            </button>
          </div>
        </section>
      )}

      {actionIsLibrary ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {library.templates.filter(template => template.canEditTemplate).map((template) => (
            <article
              key={template.id}
              className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm"
            >
              <div className="flex items-start justify-between gap-3">
                <DocumentDuplicateIcon className="size-6 text-[#896542]" />
                <span className="rounded-full bg-[#f4ede6] px-2 py-1 text-xs uppercase text-[#896542]">
                  {template.status}
                </span>
              </div>
              <h3 className="mt-5 century-font text-xl text-gray-900">
                {template.name}
              </h3>
              <p className="mt-2 text-sm text-gray-500">
                {template.ministries
                  .map((ministry) => ministry.ministryName)
                  .join(" · ")}
              </p>
              <p className="mt-3 text-sm font-medium text-[#896542]">
                {template.responsibilityCount} responsibilities · Version{" "}
                {template.version}
              </p>
              {activeAction.id === "duplicate" ? (
                <button
                  type="button"
                  onClick={() => duplicateTemplate(template)}
                  disabled={isSaving || !template.canEditTemplate}
                  className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#896542] px-4 py-2 text-sm font-semibold text-white hover:bg-[#6f4f34]"
                >
                  <DocumentDuplicateIcon className="size-4" />
                  Duplicate
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() =>
                    manageTemplate(
                      template,
                      template.status === "archived" ? "active" : "archived",
                    )
                  }
                  disabled={isSaving || !template.canEditTemplate}
                  className="mt-5 inline-flex items-center gap-2 rounded-lg border border-gray-200 px-4 py-2 text-sm font-semibold text-gray-700 hover:border-[#C1A387]"
                >
                  <ArchiveBoxIcon className="size-4" />
                  {template.status === "archived" ? "Restore" : "Archive"}
                </button>
              )}
              {activeAction.id === "archive" && template.canEditTemplate && (
                <button type="button" disabled={isSaving} onClick={() => manageTemplate(template, "delete")}
                  aria-label={`Delete ${template.name}`}
                  className="ml-2 mt-5 inline-flex items-center gap-2 rounded-lg border border-red-200 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50">
                  <TrashIcon className="size-4" />
                  Delete
                </button>
              )}
            </article>
          ))}
        </div>
      ) : (
        <div className="grid gap-6 xl:grid-cols-[1fr_20rem]">
          <form onSubmit={submitTemplate} className="space-y-6">
            <section className="rounded-2xl border border-gray-100 bg-white p-6 shadow-sm">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-semibold uppercase tracking-wider text-[#896542]">
                    {editingMinistryId
                      ? "Ministry-managed section"
                      : chapel ? "Chapel template" : "Ministry template"}
                  </p>
                  <h3 className="mt-2 century-font text-2xl text-gray-900">
                    {editingMinistryId
                      ? `${ministryName(editingMinistryId)} · ${form.name}`
                      : form.templateId
                        ? "Edit template"
                        : "New template"}
                  </h3>
                  {editingMinistryId && (
                    <p className="mt-2 text-sm text-gray-500">
                      Your changes apply to this ministry’s section on future
                      events. Other ministry sections remain unchanged.
                    </p>
                  )}
                </div>
                {form.templateId && (
                  <button
                    type="button"
                    onClick={() => {
                      setForm(initialForm(data.ministry.id))
                      setEditingMinistryId("")
                    }}
                    className="text-sm font-semibold text-gray-500 hover:text-[#896542]"
                  >
                    New instead
                  </button>
                )}
              </div>

              <div className="mt-6 grid gap-4 sm:grid-cols-2">
                <label className="text-sm font-semibold text-gray-700">
                  Template name
                  <input
                    value={form.name}
                    onChange={(event) =>
                      updateField("name", event.target.value)
                    }
                    disabled={Boolean(editingMinistryId)}
                    required
                    placeholder="High Mass with Procession"
                    className="mt-2 h-12 w-full rounded-xl border border-gray-200 px-4 font-normal outline-none focus:border-[#896542] focus:ring-2 focus:ring-[#896542]/15"
                  />
                </label>
                <label className="text-sm font-semibold text-gray-700">
                  Participation
                  <select
                    value={form.participationType}
                    onChange={(event) =>
                      updateField("participationType", event.target.value)
                    }
                    disabled={Boolean(editingMinistryId)}
                    className="mt-2 h-12 w-full rounded-xl border border-gray-200 bg-white px-4 font-normal"
                  >
                    <option value="members">Members</option>
                    <option value="volunteers">Volunteers</option>
                    <option value="both">Members and volunteers</option>
                  </select>
                </label>
              </div>
              <label className="mt-4 block text-sm font-semibold text-gray-700">
                Description
                <textarea
                  value={form.description}
                  onChange={(event) =>
                    updateField("description", event.target.value)
                  }
                  disabled={Boolean(editingMinistryId)}
                  rows={3}
                  className="mt-2 w-full rounded-xl border border-gray-200 px-4 py-3 font-normal outline-none focus:border-[#896542] focus:ring-2 focus:ring-[#896542]/15"
                />
              </label>
            </section>

            {chapel && !editingMinistryId && (
            <section className="rounded-2xl border border-gray-100 bg-white p-6 shadow-sm">
              <h3 className="century-font text-2xl text-gray-900">
                Participating ministries
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-gray-500">
                {form.templateId
                  ? "Select additional ministries below and save to share this template. Each ministry can then manage its own section."
                  : "Applying this template creates one event and connects every selected ministry."}
              </p>
              {!form.templateId && (
                <label className="mt-4 block text-sm font-semibold">Coordinating ministry
                  <select className="mt-1 block w-full rounded-lg border border-gray-200 p-3"
                    value={form.coordinatorMinistryId}
                    onChange={event => {
                      const id = event.target.value
                      if (form.ministries.length === 1 && !form.responsibilities.length &&
                          !form.ministries[0].instructions && !form.ministries[0].groupIds?.length) {
                        setForm(current => ({ ...current, coordinatorMinistryId: id, ministries: initialForm(id).ministries }))
                        return
                      }
                      if (!form.ministries.some(block => block.ministryId === id)) toggleMinistry(id)
                      updateField("coordinatorMinistryId", id)
                    }}>
                    {library.ministries.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                  </select>
                </label>
              )}
              <div className="mt-5 grid gap-2 sm:grid-cols-2">
                {library.ministries.map((ministry) => {
                  const selected = form.ministries.some(
                    (block) => block.ministryId === ministry.id,
                  )
                  const coordinator =
                    ministry.id === form.coordinatorMinistryId
                  return (
                    <label
                      key={ministry.id}
                      className="flex cursor-pointer items-center gap-3 rounded-xl border border-gray-100 p-3 hover:border-[#C1A387]"
                    >
                      <input
                        type="checkbox"
                        checked={selected}
                        disabled={coordinator}
                        onChange={() => toggleMinistry(ministry.id)}
                        className="size-4 accent-[#896542]"
                      />
                      <span className="min-w-0 flex-1 text-sm font-medium text-gray-800">
                        {ministry.name}
                      </span>
                      {coordinator && (
                        <span className="text-xs font-semibold text-[#896542]">
                          Coordinates
                        </span>
                      )}
                    </label>
                  )
                })}
              </div>
            </section>
            )}

            {form.ministries
              .filter(
                (block) =>
                  !editingMinistryId ||
                  block.ministryId === editingMinistryId,
              )
              .map((block) => {
                return <MinistryBlock key={block.ministryId} {...{
                  block, form, library, ministryName, editingMinistryId: editingMinistryId || (!chapel && data.ministry.id), levelErrors, updateBlock,
                  addResponsibility, updateResponsibility, removeResponsibility, changeResponsibilityMinistry,
                }} />
            })}

            <button
              type="submit"
              disabled={isSaving}
              className="inline-flex items-center gap-2 rounded-xl bg-[#896542] px-5 py-3 font-semibold text-white hover:bg-[#6f4f34] disabled:opacity-50"
            >
              <CheckIcon className="size-5" />
              {isSaving
                ? "Saving..."
                : editingMinistryId
                  ? `Update ${ministryName(editingMinistryId)} section`
                  : form.templateId
                  ? "Update template"
                  : "Create template"}
            </button>
          </form>

          <aside>
            <h3 className="mb-3 century-font text-xl text-gray-900">
              Existing templates
            </h3>
            <p className="mb-3 text-sm text-gray-600">
              {chapel ? "Shared templates and templates moved here by a Super Admin appear here."
                : "Super Admins can move a ministry template to Chapel Settings to add participating ministries."}
            </p>
            <div className="space-y-3">
              {library.templates
                .filter((template) => template.status !== "archived")
                .map((template) => (
                  <div key={template.id} className="overflow-hidden rounded-xl border border-gray-100 bg-white shadow-sm hover:border-[#C1A387]">
                  <button
                    type="button"
                    onClick={() => editTemplate(template)}
                    disabled={!template.canEdit}
                    className="w-full p-4 text-left"
                  >
                    <div className="flex items-start gap-3">
                      <PencilSquareIcon className="mt-0.5 size-5 shrink-0 text-[#896542]" />
                      <div className="min-w-0">
                        <p className="font-semibold text-gray-900">
                          {template.name}
                        </p>
                        <p className="mt-1 text-xs leading-relaxed text-gray-500">
                          {template.chapelManaged ? "Chapel · " : ""}
                          {template.ministries.length} {template.ministries.length === 1 ? "ministry" : "ministries"} ·{" "}
                          {template.responsibilityCount} responsibilities · v
                          {template.version}
                        </p>
                      </div>
                    </div>
                  </button>
                  {template.canPromote && (
                    <button type="button" disabled={isSaving}
                      className="w-full border-t border-gray-100 px-4 py-3 text-left text-sm font-semibold text-[#795535] hover:bg-[#fbf8f4] disabled:opacity-50"
                      onClick={() => promoteTemplate(template)}>
                      Move to Chapel
                    </button>
                  )}
                  </div>
                ))}
            </div>
          </aside>
        </div>
      )}
    </div>
  )
}

export default MinistryTemplates


export function MinistryBlock({
  block, form, library, ministryName, editingMinistryId, levelErrors = {}, updateBlock,
  addResponsibility, updateResponsibility, removeResponsibility, changeResponsibilityMinistry,
  eventEditor = false, publicOnly = false, allowPublic = false, privateEvent = false, renderExtra,
}) {
  const groups = library.ministries.find(m => m.id === block.ministryId)?.groups || []
  const responsibilities = form.responsibilities.filter(
    (responsibility) =>
      responsibility.ministryId === block.ministryId,
  )
  return (
    <section
      key={block.ministryId}
      className="mt-4 min-w-0 rounded-2xl border border-gray-100 bg-white p-3 shadow-sm sm:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-[#896542]">
            Ministry block
          </p>
          <h3 className="mt-1 century-font text-2xl text-gray-900">
            {ministryName(block.ministryId)}
          </h3>
        </div>
        <button
          type="button"
          onClick={() => addResponsibility(block.ministryId, publicOnly)}
          className="inline-flex items-center gap-2 rounded-lg bg-[#896542] px-3 py-2 text-sm font-semibold text-white hover:bg-[#6f4f34]"
        >
          <PlusIcon className="size-4" />
          {publicOnly ? "Add volunteer position" : "Add position or responsibility"}
        </button>
        {allowPublic && !publicOnly && (
          <button type="button" onClick={() => addResponsibility(block.ministryId, true)}
            className="rounded-lg border border-[#896542] px-3 py-2 text-sm font-semibold text-[#6f4f34]">
            Add volunteer position
          </button>
        )}
      </div>
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <label className="flex items-center gap-2 text-sm font-medium text-gray-700">
          <input
            type="checkbox"
            checked={block.isRequired}
            onChange={(event) =>
              updateBlock(
                block.ministryId,
                "isRequired",
                event.target.checked,
              )
            }
            className="size-4 accent-[#896542]"
          />
          Required ministry
        </label>
        <input
          value={block.instructions}
          onChange={(event) =>
            updateBlock(
              block.ministryId,
              "instructions",
              event.target.value,
            )
          }
          placeholder="Ministry-wide instructions"
          className="h-10 rounded-lg border border-gray-200 px-3 text-sm outline-none focus:border-[#896542]"
        />
      </div>
      {groups.length > 0 && (
        <fieldset className="mt-4 rounded-xl border border-gray-100 p-3">
          <legend className="px-1 text-sm font-semibold text-gray-700">Event audience</legend>
          <p className="mb-2 text-xs text-gray-500">Leave every group unchecked to include the whole ministry.</p>
          <div className="flex flex-wrap gap-4">
            {groups.map((group) => (
              <label key={group.id} className="flex items-center gap-2 text-sm text-gray-700">
                <input type="checkbox" checked={(block.groupIds || []).includes(group.id)} onChange={(event) => updateBlock(block.ministryId, "groupIds", event.target.checked ? [...(block.groupIds || []), group.id] : (block.groupIds || []).filter((id) => id !== group.id))} />
                {group.name}
              </label>
            ))}
          </div>
        </fieldset>
      )}

      <div className="mt-5 space-y-4">
        {responsibilities.length ? (
          responsibilities.map((responsibility) => (
            <div
              key={responsibility.clientId}
              className="rounded-xl border border-gray-100 p-4"
            >
              <div className={responsibility.assignmentMode === "all_available_members"
                ? "grid grid-cols-[1fr_auto] gap-3 [&>*]:min-w-0"
                : "grid gap-3 sm:grid-cols-2 lg:grid-cols-[1.3fr_1.2fr_1fr_0.5fr_auto] [&>*]:min-w-0"}>
                <select
                  disabled={responsibility.isPublicAssignment || privateEvent}
                  value={attendanceMode(responsibility)}
                  onChange={(event) =>
                    updateResponsibility(
                      responsibility.clientId,
                      "assignmentMode",
                      event.target.value,
                    )
                  }
                  aria-label={`Assignment mode for ${responsibility.name || "responsibility"}`}
                  className="h-10 rounded-lg border border-gray-200 bg-white px-3 text-sm"
                >
                  <option value="standard">{responsibility.isPublicAssignment ? "Public volunteer" : "Specific position"}</option>
                  <option value="all_available_members">All ministry members</option>
                  <option value="all_group_members" disabled={!groups.length}>All group members</option>
                </select>
                {responsibility.assignmentMode !== "all_available_members" && <>
                <input
                  value={responsibility.name}
                  onChange={(event) =>
                    updateResponsibility(
                      responsibility.clientId,
                      "name",
                      event.target.value,
                    )
                  }
                  required
                  placeholder="Responsibility name"
                  className="h-10 rounded-lg border border-gray-200 px-3 text-sm outline-none focus:border-[#896542]"
                />
                <select
                  aria-label="Responsibility type"
                  value={responsibility.responsibilityType}
                  onChange={(event) =>
                    updateResponsibility(
                      responsibility.clientId,
                      "responsibilityType",
                      event.target.value,
                    )
                  }
                  className="h-10 rounded-lg border border-gray-200 bg-white px-3 text-sm"
                >
                  <option value="position">Position</option>
                  <option value="task">Task</option>
                  <option value="open">Open</option>
                  <option value="food">Food or supply</option>
                  <option value="time_slot">Time slot</option>
                </select>
                {responsibility.responsibilityType !== "time_slot" && (
                <input
                  type="number"
                  min="1"
                  value={responsibility.quantityNeeded}
                  onChange={(event) =>
                    updateResponsibility(
                      responsibility.clientId,
                      "quantityNeeded",
                      Number(event.target.value),
                    )
                  }
                  placeholder="Quantity"
                  aria-label="Quantity needed" max={eventEditor ? 100 : undefined} required
                  className="h-10 rounded-lg border border-gray-200 px-3 text-sm"
                />
                )}
                </>}
                <button
                  type="button"
                  onClick={() =>
                    removeResponsibility(
                      responsibility.clientId,
                    )
                  }
                  aria-label={`Remove ${responsibility.name || "responsibility"}`}
                  className="rounded-lg p-2 text-gray-400 hover:bg-red-50 hover:text-red-700"
                >
                  <TrashIcon className="size-5" />
                </button>
              </div>
              {responsibility.responsibilityType === "food" && <p className="mt-2 text-sm text-gray-600">Total needed · {responsibility.quantityNeeded} units. Volunteers can bring part of the total.</p>}
              {responsibility.assignmentMode === "all_available_members" && (
                <p className="mt-2 text-sm text-gray-600">Includes all available members in the event audience who meet the selected criteria. Levels include higher ranks.</p>
              )}
              {block.groupIds?.length > 0 && responsibility.requiredGroupId && !block.groupIds.includes(responsibility.requiredGroupId) && (
                <p role="alert" className="mt-2 text-sm text-amber-800">Only members who also belong to the selected event audience qualify. Include this group above or clear the audience to include everyone.</p>
              )}
              <VolunteerFields item={responsibility} change={(key, value) => updateResponsibility(responsibility.clientId, key, value)} />
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <select
                  value={responsibility.ministryId}
                  disabled={Boolean(editingMinistryId)}
                  onChange={(event) =>
                    changeResponsibilityMinistry(
                      responsibility.clientId,
                      event.target.value,
                    )
                  }
                  required
                  aria-label={`Ministry for ${
                    responsibility.name || "responsibility"
                  }`}
                  className="h-10 rounded-lg border border-gray-200 bg-white px-3 text-sm"
                >
                  <option disabled={eventEditor} value="">Choose ministry</option>
                  {library.ministries.map((ministry) => (
                    <option key={ministry.id} value={ministry.id}>
                      {ministry.name}
                    </option>
                  ))}
                </select>
                {!responsibility.isPublicAssignment && <>
                {attendanceMode(responsibility) !== "all_available_members" && groups.length > 0 && (
                  <select
                    required={attendanceMode(responsibility) === "all_group_members"}
                    value={responsibility.requiredGroupId || ""}
                    onChange={(event) =>
                      updateResponsibility(
                        responsibility.clientId,
                        "requiredGroupId",
                        event.target.value,
                      )
                    }
                    aria-label={`Required group for ${
                      responsibility.name || "responsibility"
                    }`}
                    className="h-10 rounded-lg border border-gray-200 bg-white px-3 text-sm"
                  >
                    <option value="" disabled={attendanceMode(responsibility) === "all_group_members"}>{attendanceMode(responsibility) === "all_group_members" ? "Choose group" : "No group required"}</option>
                    {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
                  </select>
                )}
                <div
                  data-level-error={
                    levelErrors[responsibility.clientId]
                      ? "true"
                      : undefined
                  }
                >
                  <select
                    value={responsibility.requiredLevelId || ""}
                    onChange={(event) =>
                      updateResponsibility(
                        responsibility.clientId,
                        "requiredLevelId",
                        event.target.value,
                      )
                    }
                    aria-label={`Required level for ${
                      responsibility.name || "responsibility"
                    }`}
                    aria-invalid={Boolean(
                      levelErrors[responsibility.clientId],
                    )}
                    className={`h-10 w-full rounded-lg border bg-white px-3 text-sm outline-none ${
                      levelErrors[responsibility.clientId]
                        ? "border-red-500 bg-red-50 ring-2 ring-red-200"
                        : "border-gray-200 focus:border-[#896542]"
                    }`}
                  >
                    <option value="">No level required</option>
                    {library.levels
                      .filter(
                        (level) =>
                          level.ministryId ===
                          responsibility.ministryId,
                      )
                      .map((level) => (
                        <option key={level.id} value={level.id}>
                          Level {level.rankOrder} · {level.name}
                        </option>
                      ))}
                  </select>
                  {levelErrors[responsibility.clientId] && (
                    <p className="mt-1 text-xs font-medium text-red-700">
                      {levelErrors[responsibility.clientId]}
                    </p>
                  )}
                </div>
                </>}
                <select
                  value={responsibility.relativeStartMinutes}
                  onChange={(event) =>
                    updateResponsibility(
                      responsibility.clientId,
                      "relativeStartMinutes",
                      Number(event.target.value),
                    )
                  }
                  aria-label="Responsibility time offset"
                  className="h-10 rounded-lg border border-gray-200 px-3 text-sm"
                >
                  <option value="0">At event start</option>
                  <option value="-15">-15m</option>
                  <option value="-30">-30m</option>
                  <option value="-45">-45m</option>
                  <option value="-60">-1h</option>
                  <option value="-120">-2h</option>
                </select>
                <span className="text-xs text-gray-500 sm:col-span-2">
                  Time offset from the event start. Negative values mean the responsibility begins earlier.
                </span>
                {responsibility.isPublicAssignment ? (
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={!!responsibility.approvalRequired}
                      onChange={e => updateResponsibility(responsibility.clientId, "approvalRequired", e.target.checked)} />
                    Require signup approval
                  </label>
                ) : responsibility.assignmentMode !== "all_available_members" && <><label className="flex items-center gap-2 text-sm text-gray-600">
                  <input
                    type="checkbox"
                    checked={responsibility.isRequired}
                      onChange={(event) =>
                      updateResponsibility(
                        responsibility.clientId,
                        "isRequired",
                        event.target.checked,
                      )
                    }
                    className="size-4 accent-[#896542]"
                  />
                  Required responsibility
                </label>
                <label className="flex items-center gap-3 text-sm font-semibold text-gray-600 sm:col-span-2">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={responsibility.substitutionAllowed !== false}
                    aria-label={`Substitutions for ${responsibility.name || "responsibility"}`}
                      onClick={() =>
                      updateResponsibility(
                        responsibility.clientId,
                        "substitutionAllowed",
                        responsibility.substitutionAllowed === false,
                      )
                    }
                    className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
                      responsibility.substitutionAllowed !== false
                        ? "bg-orange-500"
                        : "bg-gray-300"
                    }`}
                  >
                    <span
                      className={`absolute left-0 top-0.5 size-5 rounded-full bg-white shadow transition-transform ${
                        responsibility.substitutionAllowed !== false
                          ? "translate-x-5"
                          : "translate-x-0.5"
                      }`}
                    />
                  </button>
                  SUB
                </label></>}
                {renderExtra?.(responsibility)}
              </div>
            </div>
          ))
        ) : (
          <div className="rounded-xl border border-dashed border-gray-200 p-5 text-center">
            <p className="text-sm font-semibold text-gray-700">
              Flexible ministry staffing
            </p>
            <p className="mt-1 text-sm text-gray-500">
              No positions are required. This ministry can organize
              as many participants as needed for each event.
            </p>
          </div>
        )}
      </div>
    </section>
  )
}
