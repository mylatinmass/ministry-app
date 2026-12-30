import { attendanceMode, changeAttendanceMode, rosterHeading } from "../../utils/attendanceMode"
import EventRoster, { rosterPeople } from "./EventRoster"
import { createPortal } from "react-dom"
import VolunteerFields from "./VolunteerFields"
import { ministryFetch as fetch } from "../../utils/deviceSession"
import useVolunteerToggles from "./useVolunteerToggles"
import EventNotesField from "./EventNotesField"
import VolunteerEventInfo from "./VolunteerEventInfo"
import * as React from "react"
import {
  ArrowLeftIcon,
  BellAlertIcon,
  CalendarDaysIcon,
  CheckCircleIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  MapPinIcon,
  ClipboardDocumentIcon,
  DocumentDuplicateIcon,
  EnvelopeIcon,
  LinkIcon,
  PencilSquareIcon,
  PlusIcon,
  PaperAirplaneIcon,
  TrashIcon,
  XCircleIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import toLocalDateTimeInput from "../../utils/toLocalDateTimeInput"
import { MINISTRY_SESSION_KEY } from "./MinistryLogin"
import MinistryOrdoReference from "./MinistryOrdoReference"
import VolunteerTaskList from "./VolunteerTaskList"
import useAccessibleDialog from "../../hooks/useAccessibleDialog"

const blankResponsibility = {
  responsibilityId: "",
  ministryId: "",
  name: "",
  responsibilityType: "position",
  assignmentMode: "standard",
  preferredAssigneeUserId: "",
  quantityNeeded: 1,
  approvalRequired: false,
  substitutionAllowed: true,
  isRequired: true,
  requiredLevelId: "",
  requiredGroupId: "",
  relativeStartMinutes: 0,
  instructions: "",
}

const servingPreferenceLabels = {
  prefer: "Always available",
  sometimes: "Can help sometimes",
  if_necessary: "Available if necessary",
  cannot_serve: "Cannot serve",
  not_specified: "Not specified",
}

const isExpectedAttendanceMode = (assignmentMode) =>
  [
    "all_available_members",
    "all_active_members",
    "source_event_assignees",
  ].includes(assignmentMode)

const isUnavailableAssignment = (status) =>
  ["declined", "cancelled"].includes(status)

const isConfirmedAssignment = (assignment) =>
  ["confirmed", "completed"].includes(assignment.status)

const assignmentResponseOrder = (assignment) => {
  if (isUnavailableAssignment(assignment.status)) return 3
  if (assignment.substitutionRequest?.status === "pending") return 2
  if (isConfirmedAssignment(assignment)) return 0
  return 1
}

const summarizeAdminIssues = (responsibilities = []) =>
  responsibilities.reduce(
    (summary, responsibility) => {
      if (!responsibility.canManage) return summary
      if (responsibility.isRequired && !responsibility.unlimitedCapacity) {
        summary.shortages += Math.max(
          0,
          responsibility.quantityNeeded - responsibility.assignedQuantity,
        )
      }
      for (const assignment of responsibility.assignments || []) {
        summary.conflicts += assignment.conflictCount || 0
        if (
          assignment.status === "change_requested" ||
          assignment.substitutionRequest?.status === "pending"
        ) {
          summary.requests += 1
        }
      }
      return summary
    },
    { shortages: 0, conflicts: 0, requests: 0 },
  )

const formatDutyTime = (eventStart, offsetMinutes = 0) =>
  new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(
    new Date(
      new Date(eventStart).getTime() + Number(offsetMinutes || 0) * 60_000,
    ),
  )

const MinistryEventDetails = ({ event, ministryName, onClose, onClone, onIssuesResolved }) => {
  const [loadedDetails, setDetails] = React.useState(null)
  const details = loadedDetails?.id === event?.id ? loadedDetails : null
  const [notesDraft, setNotesDraft] = React.useState(null)
  const [eventNameDraft, setEventNameDraft] = React.useState(null)
  const [rsvpDeadlineDraft, setRsvpDeadlineDraft] = React.useState(null)
  const [isSavingRsvpDeadline, setIsSavingRsvpDeadline] = React.useState(false)
  const [isQueueingRsvpReminder, setIsQueueingRsvpReminder] = React.useState(false)
  const [roll, setRoll] = React.useState(null)
  React.useEffect(() => setRoll(null), [event?.id])
  const [isDeletingEvent, setIsDeletingEvent] = React.useState(false)
  const savedAssignmentSelections = React.useRef({})
  const [isLoading, setIsLoading] = React.useState(false)
  const [isSavingResponsibility, setIsSavingResponsibility] =
    React.useState(false)
  const [isEditingResponsibilities, setIsEditingResponsibilities] =
    React.useState(false)
  const [responsibilityForm, setResponsibilityForm] =
    React.useState(null)
  const [assignmentSelections, setAssignmentSelections] =
    React.useState({})
  const [savingAssignmentId, setSavingAssignmentId] =
    React.useState("")
  const [matchingConflictPreview, setMatchingConflictPreview] =
    React.useState(null)
  const [signupCode, setSignupCode] = React.useState("")
  const [generalVolunteerUnlimited, setGeneralVolunteerUnlimited] =
    React.useState(true)
  const [generalVolunteerLimit, setGeneralVolunteerLimit] = React.useState(10)
  const [isSavingSignup, setIsSavingSignup] = React.useState(false)
  const [substitutionForm, setSubstitutionForm] = React.useState(null)
  const [savingSubstitutionId, setSavingSubstitutionId] = React.useState("")
  const [isPresented, setIsPresented] = React.useState(false)
  const [message, setMessage] = React.useState("")
  const [errorMessage, setErrorMessage] = React.useState("")
  const [privateDetails, setPrivateDetails] = React.useState(null)
  const [canManagePrivateDetails, setCanManagePrivateDetails] = React.useState(false)
  const [isSavingPrivateDetails, setIsSavingPrivateDetails] = React.useState(false)
  const [showParticipantMessage, setShowParticipantMessage] = React.useState(false)
  const [isSendingParticipantMessage, setIsSendingParticipantMessage] = React.useState(false)
  const [participantMessage, setParticipantMessage] = React.useState({
    messageType: "email",
    subject: "",
    body: "",
  })
  const closeTimer = React.useRef(null)

  const loadDetails = React.useCallback(async () => {
    if (!event?.id) {
      setDetails(null)
      return
    }
    setIsLoading(true)
    setErrorMessage("")
    try {
      const url = new URL(
        getFunctionEndpoint("scheduling/events"),
        window.location.origin,
      )
      url.searchParams.set("eventId", event.id)
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${window.sessionStorage.getItem(
            MINISTRY_SESSION_KEY,
          )}`,
        },
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to load event")
      }
      setDetails(result)
      const nextSelections = {}
      for (const responsibility of result.responsibilities || []) {
        if (responsibility.isPublicAssignment) continue
        const memberAssignments = (responsibility.assignments || []).filter(
          (assignment) => !assignment.isVolunteer,
        )
        for (let index = 0; index < responsibility.quantityNeeded; index += 1) {
          const assignment = memberAssignments[index]
          nextSelections[`${responsibility.id}:${index}`] = {
            assignmentId: assignment?.id || "",
            userId: assignment?.userId || "",
          }
        }
      }
      savedAssignmentSelections.current = nextSelections
      setAssignmentSelections(nextSelections)
      setMatchingConflictPreview(null)
      if (result.canSeeProtectedDetails) {
        const privateUrl = new URL(
          getFunctionEndpoint("scheduling/priest-appointment-details"),
          window.location.origin,
        )
        privateUrl.searchParams.set("eventId", event.id)
        const privateResponse = await fetch(privateUrl, {
          headers: {
            Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
          },
        })
        const privateResult = await privateResponse.json()
        if (privateResponse.ok) {
          setPrivateDetails({
            personName: privateResult.details?.person_name || "",
            phone: privateResult.details?.phone || "",
            address: privateResult.details?.address || "",
            instructions: privateResult.details?.instructions || "",
            privateNotes: privateResult.details?.private_notes || "",
          })
          setCanManagePrivateDetails(Boolean(privateResult.canManageProtectedDetails))
        }
      } else {
        setPrivateDetails(null)
        setCanManagePrivateDetails(false)
      }
      setSignupCode(result.signup_code || "")
      const generalVolunteer = result.responsibilities?.find(
        (responsibility) =>
          responsibility.isPublicAssignment &&
          responsibility.name.toLowerCase() === "general volunteer",
      )
      setGeneralVolunteerUnlimited(
        generalVolunteer?.unlimitedCapacity ?? true,
      )
      setGeneralVolunteerLimit(
        generalVolunteer?.unlimitedCapacity
          ? 10
          : generalVolunteer?.quantityNeeded || 10,
      )
      return result
    } catch (error) {
      setErrorMessage(error.message)
      return null
    } finally {
      setIsLoading(false)
    }
  }, [event?.id])

  React.useEffect(() => {
    setResponsibilityForm(null)
    setEventNameDraft(null)
    setNotesDraft(null)
    setRsvpDeadlineDraft(null)
    setIsEditingResponsibilities(false)
    setMessage("")
    loadDetails()
  }, [loadDetails])

  React.useEffect(() => {
    if (!event?.id) {
      setIsPresented(false)
      return undefined
    }
    const frame = window.requestAnimationFrame(() => setIsPresented(true))
    return () => window.cancelAnimationFrame(frame)
  }, [event?.id])

  React.useEffect(
    () => () => {
      if (closeTimer.current) window.clearTimeout(closeTimer.current)
    },
    [],
  )

  const closeDetails = React.useCallback(() => {
    setIsPresented(false)
    if (closeTimer.current) window.clearTimeout(closeTimer.current)
    closeTimer.current = window.setTimeout(onClose, 300)
  }, [onClose])
  const dialogRef = useAccessibleDialog(Boolean(event), roll ? () => setRoll(null) : closeDetails, () => {
    if (roll) return setRoll(null)
    if (!isPresented || savingAssignmentId || savingSubstitutionId || isSendingParticipantMessage ||
        isSavingResponsibility || isSavingRsvpDeadline || isDeletingEvent) return
    if (matchingConflictPreview) return setMatchingConflictPreview(null)
    if (showParticipantMessage) return setShowParticipantMessage(false)
    if (substitutionForm) return setSubstitutionForm(null)
    if (responsibilityForm || eventNameDraft !== null || rsvpDeadlineDraft !== null ||
        notesDraft !== null || hasUnsavedChanges) {
      if (!window.confirm("Discard unsaved changes?")) return
      if (responsibilityForm) return setResponsibilityForm(null)
      if (eventNameDraft !== null) return setEventNameDraft(null)
      if (rsvpDeadlineDraft !== null) return setRsvpDeadlineDraft(null)
      if (notesDraft !== null) return setNotesDraft(null)
      if (isEditingResponsibilities) setAssignmentSelections(savedAssignmentSelections.current)
    }
    if (isEditingResponsibilities) setIsEditingResponsibilities(false)
    else closeDetails()
  })

  const { toggle: updateTimeSlot, optimistic } = useVolunteerToggles(
    event?.id,
    async (slot, selected) => {
      setMessage("")
      setErrorMessage("")
      const response = await fetch(getFunctionEndpoint("scheduling/events"), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
        },
        body: JSON.stringify({
          action: "set_member_signup",
          eventId: event.id,
          responsibilityId: slot.id,
          ...slot.signupDetails,
          selected,
        }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to update signup")
      if (selected && slot.approvalRequired) setMessage(result.message)
    },
    async () => {
      const updated = await loadDetails()
      window.dispatchEvent(new Event("ministry-events-updated"))
      if (!updated) throw new Error("Could not refresh tasks. Reopen this event to check your signups.")
    },
    setErrorMessage,
  )

  if (!event || typeof document === "undefined") return null

  const displayedEvent = details || event
  const currentUserAssignments = (details?.responsibilities || []).flatMap(
    (responsibility) =>
      (responsibility.assignments || [])
        .filter(
          (assignment) =>
            assignment.userId === details?.currentUserId &&
            assignment.status !== "replaced",
        )
        .map((assignment) => ({ ...assignment, responsibility })),
  )

  const savePrivateDetails = async () => {
    setIsSavingPrivateDetails(true)
    setErrorMessage("")
    try {
      const response = await fetch(
        getFunctionEndpoint("scheduling/priest-appointment-details"),
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
          },
          body: JSON.stringify({ eventId: displayedEvent.id, ...privateDetails }),
        },
      )
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to update private details")
      setMessage(result.message)
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsSavingPrivateDetails(false)
    }
  }

  const start = new Date(displayedEvent.start_time)
  const end = new Date(displayedEvent.end_time)

  const manageableMinistries = (details?.ministries || []).filter(
    (ministry) => ministry.canManage,
  )
  const canManageEvent = Boolean(details?.canManageEvent)
  const eventCanChange = canManageEvent &&
    !["cancelled", "completed", "archived"].includes(displayedEvent.status)
  const canEditEventName = canManageEvent && eventCanChange
  const canEditRsvpDeadline = canManageEvent && eventCanChange
  const canForceRsvpReminder = Boolean(details?.canForceRsvpReminder)
  const rsvpReminderQueuedToday = Boolean(details?.rsvpReminderQueuedToday)
  const rsvpDeadline = displayedEvent.confirmation_deadline_at
  const canDeleteEvent = canManageEvent && displayedEvent.status !== "archived"
  const canPublishDraft = canManageEvent && displayedEvent.status === "draft"
  const canMessageParticipants = canManageEvent && !canPublishDraft
  const canAddPublicVolunteer = canManageEvent &&
    displayedEvent.visibility !== "private" &&
    ["volunteers", "both"].includes(displayedEvent.participation_type)
  const formMode = attendanceMode(responsibilityForm || {})
  const formGroups = (details?.groups || []).filter(group => group.ministryId === responsibilityForm?.ministryId)
  const editingPublicVolunteer = responsibilityForm?.ministryId === "public_volunteers"
  const eventDisplayName =
    displayedEvent.title?.trim() || displayedEvent.template_name?.trim() || "Event"
  const newEventName = eventNameDraft?.trim()
  const eventNameChanged = canEditEventName && eventNameDraft !== null &&
    newEventName !== (displayedEvent.title || "").trim()

  const changedAssignmentResponsibilities = new Set(
    (details?.responsibilities || [])
      .filter((responsibility) =>
        responsibility.canManage &&
        !responsibility.isPublicAssignment &&
        responsibility.status !== "cancelled" &&
        !isExpectedAttendanceMode(responsibility.assignmentMode),
      )
      .filter((responsibility) =>
        Array.from({ length: responsibility.quantityNeeded }, (_, index) => {
          const key = `${responsibility.id}:${index}`
          return assignmentSelections[key]?.userId !== savedAssignmentSelections.current[key]?.userId
        }).some(Boolean),
      )
      .map((responsibility) => responsibility.id),
  )
  const canEditNotes = isEditingResponsibilities && eventCanChange && displayedEvent.visibility !== "private"
  const notesChanged = canEditNotes && notesDraft !== null && notesDraft.trim() !== (displayedEvent.public_notes || "")
  const hasUnsavedChanges = notesChanged || eventNameChanged || changedAssignmentResponsibilities.size > 0

  const saveRsvpDeadline = async (submitEvent) => {
    submitEvent.preventDefault()
    if (!canEditRsvpDeadline || rsvpDeadlineDraft === null || isSavingRsvpDeadline) return
    setIsSavingRsvpDeadline(true)
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(getFunctionEndpoint("scheduling/events"), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
        },
        body: JSON.stringify({
          action: "set_rsvp_deadline",
          eventId: displayedEvent.id,
          confirmationDeadline: rsvpDeadlineDraft ? new Date(rsvpDeadlineDraft).toISOString() : null,
        }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to update the RSVP deadline")
      setDetails((current) => current?.id === displayedEvent.id
        ? { ...current, confirmation_deadline_at: result.confirmationDeadline }
        : current)
      setRsvpDeadlineDraft(null)
      await loadDetails()
      setMessage(result.message)
      window.dispatchEvent(new Event("ministry-events-updated"))
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsSavingRsvpDeadline(false)
    }
  }

  const forceRsvpReminder = async () => {
    if (!canForceRsvpReminder || isQueueingRsvpReminder || rsvpReminderQueuedToday) return
    setIsQueueingRsvpReminder(true)
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(getFunctionEndpoint("scheduling/events"), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
        },
        body: JSON.stringify({ action: "force_rsvp_reminder", eventId: displayedEvent.id }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to queue the RSVP reminder")
      setDetails((current) => current?.id === displayedEvent.id
        ? { ...current, rsvpReminderQueuedToday: result.rsvpReminderQueuedToday }
        : current)
      setMessage(result.message)
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsQueueingRsvpReminder(false)
    }
  }

  const deleteEvent = async () => {
    if (!canDeleteEvent || isDeletingEvent || savingAssignmentId) return
    if (!window.confirm(
      `Delete “${eventDisplayName}” on ${formatDutyTime(displayedEvent.start_time)}? This removes this event from the schedule and cancels its active assignments. Event history is retained.`,
    )) return
    setIsDeletingEvent(true)
    setErrorMessage("")
    try {
      const response = await fetch(getFunctionEndpoint("scheduling/events"), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
        },
        body: JSON.stringify({ action: "delete_event", eventId: displayedEvent.id }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to delete event")
      setDetails((current) => ({ ...current, status: "archived" }))
      window.dispatchEvent(new Event("ministry-events-updated"))
      closeDetails()
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsDeletingEvent(false)
    }
  }

  const sendParticipantMessage = async (submitEvent) => {
    submitEvent.preventDefault()
    setIsSendingParticipantMessage(true)
    setErrorMessage("")
    setMessage("")
    try {
      const response = await fetch(getFunctionEndpoint("messages"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
        },
        body: JSON.stringify({
          audience: "event_participants",
          eventId: displayedEvent.id,
          ...participantMessage,
        }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to message participants")
      const summary = result.deliverySummary || {}
      const acceptedCount = Number(summary.acceptedCount || 0)
      const pendingCount = Number(summary.pendingCount || 0)
      const failedCount = Number(summary.failedCount || 0)
      const skippedCount = Number(summary.skippedCount || 0)
      const participantLabel = `${result.recipientCount} event participant${result.recipientCount === 1 ? "" : "s"}`
      setMessage(
        acceptedCount > 0
          ? `Message processed for ${participantLabel}: ${acceptedCount} ${acceptedCount === 1 ? "delivery" : "deliveries"} accepted${skippedCount ? ` and ${skippedCount} unavailable` : ""}.`
          : pendingCount > 0 || result.deliveryProcessingDeferred
            ? `Message queued for ${participantLabel}. Delivery will continue in the background.`
            : failedCount > 0
              ? `Message saved for ${participantLabel}, but delivery failed. It will be retried automatically.`
              : `Message saved for ${participantLabel}, but no recipient currently has an enabled delivery channel.`,
      )
      setParticipantMessage({ messageType: "email", subject: "", body: "" })
      setShowParticipantMessage(false)
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsSendingParticipantMessage(false)
    }
  }

  const startAddingResponsibility = () => {
    setMessage("")
    setErrorMessage("")
    setResponsibilityForm({
      ...blankResponsibility,
      ministryId: canAddPublicVolunteer &&
        (displayedEvent.participation_type === "volunteers" || !manageableMinistries.length)
        ? "public_volunteers"
        : manageableMinistries[0]?.ministryId || "",
    })
  }

  const startEditingResponsibility = (responsibility) => {
    setMessage("")
    setErrorMessage("")
    setResponsibilityForm({
      responsibilityId: responsibility.id,
      ministryId: responsibility.isPublicAssignment ? "public_volunteers" : responsibility.ministryId,
      name: responsibility.name,
      ...responsibility.volunteerOptions,
      responsibilityType: responsibility.volunteerOptions?.open ? "open" : responsibility.responsibilityType,
      assignmentMode: responsibility.assignmentMode || "standard",
      preferredAssigneeUserId: responsibility.preferredAssigneeUserId || "",
      quantityNeeded: responsibility.quantityNeeded,
      approvalRequired: responsibility.approvalRequired,
      substitutionAllowed: responsibility.substitutionAllowed !== false,
      isRequired: responsibility.isRequired,
      requiredLevelId: responsibility.requiredLevelId || "",
      requiredGroupId: responsibility.requiredGroupId || "",
      relativeStartMinutes: responsibility.responsibilityType === "time_slot" && responsibility.dutyStartTime
        ? Math.round((Date.parse(responsibility.dutyStartTime) - Date.parse(displayedEvent.start_time)) / 60_000)
        : responsibility.relativeStartMinutes,
      instructions: responsibility.isPublicAssignment ? responsibility.description : responsibility.instructions,
    })
  }

  const updateResponsibilityField = (field, value) =>
    setResponsibilityForm((current) => ({
      ...current,
      [field]: value,
      ...(field === "ministryId"
        ? { requiredLevelId: "", requiredGroupId: "" }
        : {}),
    }))

  const submitSubstitutionRequest = async (submitEvent) => {
    submitEvent.preventDefault()
    if (!substitutionForm?.assignmentId) return
    setSavingSubstitutionId(substitutionForm.assignmentId)
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(
        getFunctionEndpoint("scheduling/events"),
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${window.sessionStorage.getItem(
              MINISTRY_SESSION_KEY,
            )}`,
          },
          body: JSON.stringify({
            action: "request_substitute",
            eventId: displayedEvent.id,
            assignmentId: substitutionForm.assignmentId,
            reason: substitutionForm.reason,
          }),
        },
      )
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to request a substitute")
      }
      setMessage(result.message)
      setSubstitutionForm(null)
      await loadDetails()
      window.dispatchEvent(new Event("ministry-events-updated"))
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setSavingSubstitutionId("")
    }
  }

  const acceptSubstitution = async (offer) => {
    setSavingSubstitutionId(offer.requestId)
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(
        getFunctionEndpoint("scheduling/events"),
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${window.sessionStorage.getItem(
              MINISTRY_SESSION_KEY,
            )}`,
          },
          body: JSON.stringify({
            action: "accept_substitute",
            eventId: displayedEvent.id,
            substitutionRequestId: offer.requestId,
          }),
        },
      )
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to accept this substitution")
      }
      setMessage(result.message)
      await loadDetails()
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setSavingSubstitutionId("")
    }
  }

  const confirmMyAssignments = async (assignmentIds) => {
    setSavingAssignmentId("confirm-my-assignments")
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(getFunctionEndpoint("scheduling/events"), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
        },
        body: JSON.stringify({
          action: "confirm_my_assignments",
          assignmentIds,
          eventId: displayedEvent.id,
        }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to confirm attendance")
      setMessage(result.message)
      await loadDetails()
      window.dispatchEvent(new Event("ministry-events-updated"))
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setSavingAssignmentId("")
    }
  }

  const declineAssignment = async (assignmentId, byAdmin = false) => {
    setSavingSubstitutionId(assignmentId)
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(getFunctionEndpoint("scheduling/events"), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
        },
        body: JSON.stringify({
          action: byAdmin ? "mark_not_coming" : "decline_assignment",
          eventId: displayedEvent.id,
          assignmentId,
        }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to update attendance")
      setMessage(result.message)
      await loadDetails()
      window.dispatchEvent(new Event("ministry-events-updated"))
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setSavingSubstitutionId("")
    }
  }

  const saveResponsibility = async (submitEvent) => {
    submitEvent.preventDefault()
    const updateScope =
      responsibilityForm.responsibilityId && displayedEvent.recurrence_group_id
        ? submitEvent.nativeEvent?.submitter?.value === "this_and_future"
          ? "this_and_future"
          : "this_event"
        : "this_event"
    setIsSavingResponsibility(true)
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(
        getFunctionEndpoint("scheduling/events"),
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${window.sessionStorage.getItem(
              MINISTRY_SESSION_KEY,
            )}`,
          },
          body: JSON.stringify({
            action: responsibilityForm.responsibilityId
              ? "update_responsibility"
              : "add_responsibility",
            eventId: displayedEvent.id,
            updateScope,
            ...responsibilityForm,
            isPublicAssignment: editingPublicVolunteer,
          }),
        },
      )
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to save responsibility")
      }
      setMessage(result.message)
      setResponsibilityForm(null)
      await loadDetails()
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsSavingResponsibility(false)
    }
  }

  const cancelResponsibility = async (responsibility) => {
    const confirmed = window.confirm(
      `Cancel "${responsibility.name}" for this event? Active assignments will also be cancelled, but history will be retained.`,
    )
    if (!confirmed) return

    setIsSavingResponsibility(true)
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(
        getFunctionEndpoint("scheduling/events"),
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${window.sessionStorage.getItem(
              MINISTRY_SESSION_KEY,
            )}`,
          },
          body: JSON.stringify({
            action: "cancel_responsibility",
            eventId: displayedEvent.id,
            responsibilityId: responsibility.id,
          }),
        },
      )
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to cancel responsibility")
      }
      setMessage(result.message)
      setResponsibilityForm(null)
      await loadDetails()
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsSavingResponsibility(false)
    }
  }

  const updateAssignmentSlot = (slotKey, userId) => {
    setAssignmentSelections((current) => ({
      ...current,
      [slotKey]: {
        assignmentId: current[slotKey]?.assignmentId || "",
        userId,
      },
    }))
  }

  const autoAssign = () => {
    const problematicAssignmentIds = new Set()
    for (const responsibility of details?.responsibilities || []) {
      if (!responsibility.canManage) continue
      for (const assignment of responsibility.assignments || []) {
        if (
          isUnavailableAssignment(assignment.status) ||
          assignment.status === "change_requested" ||
          assignment.substitutionRequest?.status === "pending" ||
          assignment.conflictCount > 0
        ) {
          problematicAssignmentIds.add(assignment.id)
        }
      }
    }
    const next = { ...assignmentSelections }
    for (const responsibility of details?.responsibilities || []) {
      if (responsibility.isPublicAssignment || !responsibility.canManage) continue
      for (let index = 0; index < responsibility.quantityNeeded; index += 1) {
        const slotKey = `${responsibility.id}:${index}`
        const currentAssignment = (responsibility.assignments || []).find(
          (assignment) => assignment.id === next[slotKey]?.assignmentId,
        )
        const needsReplacement = currentAssignment && (
          isUnavailableAssignment(currentAssignment.status) ||
          currentAssignment.status === "change_requested" ||
          currentAssignment.substitutionRequest?.status === "pending" ||
          currentAssignment.conflictCount > 0
        )
        if (next[slotKey]?.userId && !needsReplacement) continue
        const member = (responsibility.availableMembers || []).find(
          (candidate) =>
            candidate.automaticEligible !== false &&
            candidate.userId !== currentAssignment?.userId &&
            !overlapsSelection(next, responsibility, slotKey, candidate.userId, problematicAssignmentIds),
        )
        if (member) {
          problematicAssignmentIds.delete(currentAssignment?.id)
          next[slotKey] = {
            assignmentId: currentAssignment?.id || "",
            userId: member.userId,
          }
        } else if (needsReplacement) {
          next[slotKey] = {
            assignmentId: currentAssignment.id,
            userId: "",
          }
        }
      }
    }
    setAssignmentSelections(next)
  }

  const saveAssignments = async () => {
    if (!hasUnsavedChanges) return true
    if (eventNameChanged && !newEventName) {
      setErrorMessage("Enter an event name before saving.")
      return false
    }
    setSavingAssignmentId("batch")
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(
        getFunctionEndpoint("scheduling/events"),
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${window.sessionStorage.getItem(
              MINISTRY_SESSION_KEY,
            )}`,
          },
          body: JSON.stringify({
            action: "save_assignments",
            eventId: displayedEvent.id,
            ...(notesChanged ? { notes: notesDraft.trim() } : {}),
            ...(eventNameChanged ? { title: newEventName } : {}),
            slots: Object.entries(assignmentSelections)
              .filter(([slotKey]) => changedAssignmentResponsibilities.has(slotKey.split(":")[0]))
              .map(([slotKey, selection]) => ({
                responsibilityId: slotKey.split(":")[0],
                assignmentId: selection?.assignmentId || null,
                userId: selection?.userId || null,
              })),
          }),
        },
      )
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to assign member")
      }
      setMessage("Changes saved")
      setEventNameDraft(null)
      setNotesDraft(null)
      const refreshedDetails = await loadDetails()
      window.dispatchEvent(new Event("ministry-events-updated"))
      if (refreshedDetails) {
        const remainingIssues = summarizeAdminIssues(
          refreshedDetails.responsibilities || [],
        )
        if (
          remainingIssues.shortages +
            remainingIssues.conflicts +
            remainingIssues.requests ===
          0
        ) {
          onIssuesResolved?.(displayedEvent.id)
        }
      }
      return true
    } catch (error) {
      setErrorMessage(error.message)
      return false
    } finally {
      setSavingAssignmentId("")
    }
  }

  const finishEditing = async () => {
    if (hasUnsavedChanges && !(await saveAssignments())) return
    setIsEditingResponsibilities(false)
    setResponsibilityForm(null)
    setMatchingConflictPreview(null)
    setRsvpDeadlineDraft(null)
    setEventNameDraft(null)
    setNotesDraft(null)
  }

  const previewMatchingConflicts = async () => {
    const changed = []
    for (const [slotKey, selection] of Object.entries(assignmentSelections)) {
      if (!selection?.userId) continue
      const responsibilityId = slotKey.split(":")[0]
      const responsibility = details?.responsibilities?.find(
        (item) => item.id === responsibilityId,
      )
      const current = responsibility?.assignments?.find(
        (assignment) => assignment.id === selection.assignmentId,
      )
      if (!current || current.userId !== selection.userId) {
        changed.push({
          responsibilityId,
          responsibilityName: responsibility?.name || "Position",
          userId: selection.userId,
          replacedUserId: current?.userId || null,
        })
      }
    }
    if (changed.length !== 1) {
      setErrorMessage(
        changed.length
          ? "Change one position at a time to apply it to matching conflicts."
          : "Select a replacement member first.",
      )
      return
    }
    setSavingAssignmentId("matching-preview")
    setErrorMessage("")
    try {
      const response = await fetch(getFunctionEndpoint("scheduling/events"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
        },
        body: JSON.stringify({
          action: "preview_matching_conflicts",
          eventId: displayedEvent.id,
          responsibilityId: changed[0].responsibilityId,
          userId: changed[0].userId,
          replacedUserId: changed[0].replacedUserId,
        }),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to check matching schedules")
      }
      setMatchingConflictPreview({ ...changed[0], ...result })
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setSavingAssignmentId("")
    }
  }

  const applyMatchingConflicts = async () => {
    if (!matchingConflictPreview) return
    const selection = matchingConflictPreview
    const saved = await saveAssignments()
    if (!saved) return
    setSavingAssignmentId("matching-apply")
    setErrorMessage("")
    try {
      const response = await fetch(getFunctionEndpoint("scheduling/events"), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
        },
        body: JSON.stringify({
          action: "apply_matching_conflicts",
          eventId: displayedEvent.id,
          responsibilityId: selection.responsibilityId,
          userId: selection.userId,
          replacedUserId: selection.replacedUserId,
        }),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to update matching schedules")
      }
      setMessage(result.message)
      setMatchingConflictPreview(null)
      await loadDetails()
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setSavingAssignmentId("")
    }
  }

  const recordServiceOutcome = async (assignment, outcome) => {
    if (!outcome) return
    setSavingAssignmentId(assignment.id)
    setMessage("")
    setErrorMessage("")
    try {
      const note =
        outcome === "substitute_served"
          ? window.prompt("Who served as the informal substitute?", "") || ""
          : ""
      const response = await fetch(
        getFunctionEndpoint("scheduling/events"),
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${window.sessionStorage.getItem(
              MINISTRY_SESSION_KEY,
            )}`,
          },
          body: JSON.stringify({
            action: "record_service_outcome",
            eventId: displayedEvent.id,
            assignmentId: assignment.id,
            outcome,
            note,
          }),
        },
      )
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to record service outcome")
      }
      setMessage(result.message)
      await loadDetails()
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setSavingAssignmentId("")
    }
  }

  const configureVolunteerSignup = async (signupOpen) => {
    setIsSavingSignup(true)
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(getFunctionEndpoint("scheduling/events"), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${window.sessionStorage.getItem(
            MINISTRY_SESSION_KEY,
          )}`,
        },
        body: JSON.stringify({
          action: "configure_volunteer_signup",
          eventId: displayedEvent.id,
          signupCode,
          signupOpen,
          generalVolunteerUnlimited,
          generalVolunteerLimit: Number(generalVolunteerLimit),
        }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to save volunteer link")
      setMessage(result.message)
      await loadDetails()
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsSavingSignup(false)
    }
  }

  const volunteerUrl = displayedEvent.signup_code
    ? `${window.location.origin}/volunteer/${displayedEvent.signup_code}`
    : ""
  const parsedGeneralVolunteerLimit = Number(generalVolunteerLimit)
  const generalVolunteerCapacityValid =
    generalVolunteerUnlimited ||
    (Number.isInteger(parsedGeneralVolunteerLimit) &&
      parsedGeneralVolunteerLimit >= 1 &&
      parsedGeneralVolunteerLimit <= 10000)

  const copyVolunteerUrl = async () => {
    if (!volunteerUrl) return
    try {
      await navigator.clipboard.writeText(volunteerUrl)
      setMessage("Volunteer link copied")
    } catch {
      setErrorMessage("Could not copy the link. Select the signup URL to copy it.")
    }
  }

  const activeResponsibilities = (details?.responsibilities || []).filter(
    (responsibility) =>
      !["cancelled", "deleted"].includes(responsibility.status),
  )
  const groupedResponsibilities = activeResponsibilities.reduce(
    (groups, responsibility) => {
      const key = responsibility.isPublicAssignment
      ? "public_volunteers"
      : responsibility.ministryId || "unassigned"
      if (!groups[key]) {
        groups[key] = {
          ministryName: responsibility.isPublicAssignment ? "Public volunteers" : responsibility.ministryName || ministryName,
          items: [],
        }
      }
      groups[key].items.push(responsibility)
      return groups
    },
    {},
  )
  const overlapsSelection = (selections, responsibility, slotKey, userId, excludedIds) =>
    Object.entries(selections).some(([key, selection]) => {
      if (key === slotKey || selection.userId !== userId || excludedIds?.has(selection.assignmentId)) return false
      const other = activeResponsibilities.find((item) => item.id === key.split(":")[0])
      return other && (
        other.id === responsibility.id ||
        (Date.parse(responsibility.dutyStartTime) < Date.parse(other.dutyEndTime) &&
          Date.parse(other.dutyStartTime) < Date.parse(responsibility.dutyEndTime))
      )
    })
  const readiness = (details?.responsibilities || []).reduce(
    (summary, responsibility) => {
      if (responsibility.isRequired) {
        if (!responsibility.unlimitedCapacity) {
          summary.shortages += Math.max(
            0,
            responsibility.quantityNeeded - responsibility.assignedQuantity,
          )
        }
      }
      summary.backups += responsibility.availableMembers?.length || 0
      if (!responsibility.templateResponsibilityId) summary.overrides += 1
      for (const assignment of responsibility.assignments || []) {
        summary.conflicts += assignment.conflictCount || 0
        if (assignment.status === "change_requested") {
          summary.changeRequests += 1
        }
      }
      return summary
    },
    { shortages: 0, backups: 0, conflicts: 0, overrides: 0, changeRequests: 0 },
  )
  const adminIssues = summarizeAdminIssues(details?.responsibilities || [])
  const adminIssueCount =
    adminIssues.shortages + adminIssues.conflicts + adminIssues.requests
  const showAssignmentControls = isEditingResponsibilities
  const eventHasStarted = start.getTime() <= Date.now()
  const prioryConflictCount = (details?.responsibilities || []).reduce(
    (total, responsibility) =>
      total +
      (responsibility.assignments || []).filter(
        (assignment) => assignment.prioryAllocationConflict,
      ).length,
    0,
  )
  const eventDescription = displayedEvent.description?.trim()
  const canShareEvent = (details?.canManageEvent || details?.ministries?.some((ministry) => ministry.canManage)) &&
    displayedEvent.status === "published" && displayedEvent.visibility !== "private"
  const copyEventLink = async () => {
    const url = new URL("/", window.location.origin)
    url.searchParams.set("event", displayedEvent.id)
    try {
      await navigator.clipboard.writeText(url.href)
      setMessage("Member signup link copied")
    } catch {
      setErrorMessage("Unable to copy the member signup link.")
    }
  }
  const renderSlotToggle = (slot) => {
    if (slot.acceptsText || ["food", "time_slot"].includes(slot.responsibilityType)) {
      const task = signupOptions.find(item => item.id === slot.id)
      if (task) return <VolunteerTaskList roster={[task]} compact tasks={[task]} onToggle={updateTimeSlot} />
    }
    const { selected, disabled } = optimistic({ ...slot, selected: slot.slotClaimed, disabled: slot.slotClaimed && !slot.canReleaseSlot })
    return (
      <button
        type="button"
        role="switch"
        aria-checked={Boolean(selected)}
        aria-label={`Take ${slot.name}`}
        disabled={disabled}
        onClick={() => updateTimeSlot({ ...slot, selected })}
        className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-lg px-2 text-sm font-semibold text-gray-700 disabled:opacity-50"
      >
        <span className={`relative h-6 w-11 rounded-full transition-colors ${selected ? "bg-orange-500" : "bg-gray-300"}`}>
          <span className={`absolute left-0.5 top-0.5 size-5 rounded-full bg-white shadow transition-transform ${selected ? "translate-x-5" : ""}`} />
        </span>
      </button>
    )
  }

  const roster = activeResponsibilities.map((slot) => ({
    ...slot,
    entries: (slot.assignments || []).filter(item => !["declined", "cancelled", "replaced"].includes(item.status))
      .map(item => ({ name: [item.firstName, item.lastName].filter(Boolean).join(" "), quantity: item.quantity, contribution: item.contribution })),
  }))
  const signupOptions = roster.filter((slot) => slot.isSignupPosition && !slot.summaryOnly)
    .sort((first, second) => Date.parse(first.dutyStartTime) - Date.parse(second.dutyStartTime))
    .map((slot) => {
      const assigned = slot.assignments?.some((item) =>
        item.userId === details?.currentUserId && !["declined", "cancelled", "replaced"].includes(item.status),
      )
      return optimistic({
        ...slot,
        selected: slot.slotClaimed || assigned,
        disabled: slot.slotClaimed ? !slot.canReleaseSlot : assigned || !slot.canClaimSlot,
        availableSlots: Math.max(0, slot.quantityNeeded - slot.assignedQuantity),
      })
    })
  const hasAttendanceRoster = activeResponsibilities.some((item) =>
    isExpectedAttendanceMode(item.assignmentMode),
  )
  const showSignupView = !hasAttendanceRoster && !(isEditingResponsibilities && eventCanChange)
  const responseAssignments = currentUserAssignments.filter(({ responsibility, isMemberSlotSignup, isOwnPublicSignup }) =>
    activeResponsibilities.includes(responsibility) &&
      (rsvpDeadline || !isExpectedAttendanceMode(responsibility.assignmentMode)) && !isMemberSlotSignup && !isOwnPublicSignup,
  )

  const publishDraft = async () => {
    setSavingAssignmentId("publish-draft")
    setMessage("")
    setErrorMessage("")
    try {
      const response = await fetch(getFunctionEndpoint("scheduling/events"), {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
        },
        body: JSON.stringify({ action: "set_status", eventId: displayedEvent.id, status: "published" }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.message || "Unable to publish this draft.")
      await loadDetails()
      setMessage("Event published.")
      window.dispatchEvent(new Event("ministry-events-updated"))
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setSavingAssignmentId("")
    }
  }

  const renderEventActions = (className = "") => {
    if (!(details?.canManageEvent && onClone) && !canMessageParticipants && !canShareEvent && !canPublishDraft) {
      return null
    }
    return (
      <div className={`flex flex-wrap gap-2 ${className}`}>
        {canPublishDraft && (
          <button type="button" onClick={publishDraft} disabled={Boolean(savingAssignmentId)}
            className="rounded-xl bg-[#896542] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#6f4f34] disabled:opacity-50">
            {savingAssignmentId === "publish-draft" ? "Publishing…" : "Publish draft"}
          </button>
        )}
        {details?.canManageEvent && onClone && (
          <button
            type="button"
            onClick={() => onClone(displayedEvent)}
            className="inline-flex items-center gap-2 rounded-xl border border-[#d8c7b8] bg-white px-4 py-2.5 text-sm font-semibold text-[#6f4f34] hover:bg-[#fbf8f4]"
          >
            <DocumentDuplicateIcon className="size-5" />
            Clone
          </button>
        )}
        {canShareEvent && (
          <button type="button" onClick={copyEventLink}
            className="rounded-xl border border-[#d8c7b8] bg-white px-4 py-2.5 text-sm font-semibold text-[#6f4f34] hover:bg-[#fbf8f4]">
            Copy member signup link
          </button>
        )}
        {canMessageParticipants && (
          <button
            type="button"
            onClick={() => setShowParticipantMessage((open) => !open)}
            className="inline-flex items-center gap-2 rounded-xl border border-[#d8c7b8] bg-white px-4 py-2.5 text-sm font-semibold text-[#6f4f34] hover:bg-[#fbf8f4]"
          >
            {showParticipantMessage
              ? <XMarkIcon className="size-5" />
              : <EnvelopeIcon className="size-5" />}
            {showParticipantMessage ? "Cancel message" : "Message"}
          </button>
        )}
      </div>
    )
  }
  const renderParticipantMessageComposer = (className = "") =>
    canMessageParticipants && showParticipantMessage ? (
      <form
        onSubmit={sendParticipantMessage}
        className={`mt-4 space-y-3 rounded-2xl border border-gray-200 bg-[#fbf8f4] p-4 ${className}`}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm font-semibold text-gray-700">
            Type
            <select
              value={participantMessage.messageType}
              onChange={(changeEvent) => setParticipantMessage((current) => ({
                ...current,
                messageType: changeEvent.target.value,
                subject:
                  changeEvent.target.value === "alert" ? "" : current.subject,
              }))}
              className="mt-1 h-10 w-full rounded-lg border border-gray-200 bg-white px-3 font-normal"
            >
              <option value="email">Email</option>
              <option value="alert">Alert</option>
            </select>
          </label>
          {participantMessage.messageType === "email" && (
            <label className="text-sm font-semibold text-gray-700">
              Subject
              <input
                value={participantMessage.subject}
                onChange={(changeEvent) => setParticipantMessage((current) => ({
                  ...current,
                  subject: changeEvent.target.value,
                }))}
                required
                maxLength={250}
                className="mt-1 h-10 w-full rounded-lg border border-gray-200 bg-white px-3 font-normal"
              />
            </label>
          )}
        </div>
        <label className="block text-sm font-semibold text-gray-700">
          Message
          <textarea
            value={participantMessage.body}
            onChange={(changeEvent) => setParticipantMessage((current) => ({
              ...current,
              body: changeEvent.target.value,
            }))}
            required
            maxLength={participantMessage.messageType === "alert" ? 200 : undefined}
            rows={4}
            className="mt-1 w-full rounded-lg border border-gray-200 bg-white px-3 py-2 font-normal"
          />
        </label>
        <button
          type="submit"
          disabled={isSendingParticipantMessage}
          className="inline-flex items-center gap-2 rounded-lg bg-[#896542] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
        >
          <PaperAirplaneIcon className="size-4" />
          {isSendingParticipantMessage ? "Sending…" : "Send to participants"}
        </button>
      </form>
    ) : null

  const substitutionOffers = details?.substitutionOffers?.length > 0 && (
          <section className="mt-10 rounded-2xl border border-orange-200 bg-orange-50 p-5">
            <p className="text-xs font-semibold uppercase tracking-[0.14em] text-orange-700">
              Substitute requested
            </p>
            <div className="mt-4 space-y-3">
              {details.substitutionOffers.map((offer) => (
                <article
                  key={offer.requestId}
                  className="rounded-xl border border-orange-200 bg-white p-4"
                >
                  <p className="font-semibold text-gray-900">
                    {offer.responsibilityName}
                  </p>
                  <p className="mt-1 text-sm text-gray-600">
                    {offer.requesterFirstName} {offer.requesterLastName} needs a substitute · {formatDutyTime(
                      offer.eventStartTime,
                      offer.relativeStartMinutes,
                    )}
                  </p>
                  {offer.reason && (
                    <p className="mt-2 text-sm text-gray-600">
                      {offer.reason}
                    </p>
                  )}
                  <button
                    type="button"
                    disabled={savingSubstitutionId === offer.requestId}
                    onClick={() => acceptSubstitution(offer)}
                    className="mt-3 rounded-lg bg-[#896542] px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"
                  >
                    {savingSubstitutionId === offer.requestId
                      ? "Checking schedule…"
                      : "Accept substitution"}
                  </button>
                </article>
              ))}
            </div>
          </section>
        )

  const renderAssignmentResponseFooter = () => {
    if (!details || responseAssignments.length === 0) return null

    const canConfirm = responseAssignments.some(
      (assignment) => assignment.canConfirm,
    )
    const hasConfirmedAssignment = responseAssignments.some(
      (assignment) =>
        !isUnavailableAssignment(assignment.status) &&
        assignment.substitutionRequest?.status !== "pending" &&
        isConfirmedAssignment(assignment),
    )
    const requestedSubstitute = responseAssignments.find(
      (assignment) => assignment.substitutionRequest?.status === "pending",
    )
    const substituteAssignment = responseAssignments.find(
      (assignment) => assignment.canRequestSubstitute,
    )
    const declineableAssignment = responseAssignments.find(
      (assignment) =>
        assignment.canDeclineAssignment || assignment.canDeclineExpectation,
    )
    const declinedAssignment = responseAssignments.find((assignment) =>
      isUnavailableAssignment(assignment.status),
    )

    return (
      <footer className="ministry-bottom-bar z-20 max-h-[60dvh] shrink-0 overflow-y-auto overscroll-y-contain border-t border-gray-200 bg-white/95 px-4 py-3 shadow-[0_-8px_24px_rgba(17,24,39,0.06)] backdrop-blur sm:px-6">
        <div className="mx-auto w-full max-w-4xl">
          {substitutionForm ? (
            <form onSubmit={submitSubstitutionRequest} className="space-y-3">
              <label className="block text-sm font-semibold text-gray-700">
                Substitute request
                <textarea
                  value={substitutionForm.reason}
                  onChange={(changeEvent) =>
                    setSubstitutionForm((current) => ({
                      ...current,
                      reason: changeEvent.target.value,
                    }))
                  }
                  maxLength={1000}
                  rows={2}
                  placeholder="Add a short note for the ministry and possible substitutes."
                  className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 font-normal text-gray-700"
                />
              </label>
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={savingSubstitutionId === substitutionForm.assignmentId}
                  className="rounded-lg bg-orange-600 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
                >
                  {savingSubstitutionId === substitutionForm.assignmentId
                    ? "Sending…"
                    : "Send request"}
                </button>
                <button
                  type="button"
                  disabled={Boolean(savingSubstitutionId)}
                  onClick={() => setSubstitutionForm(null)}
                  className="rounded-lg border border-gray-200 px-4 py-2 text-sm font-semibold text-gray-700"
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <div className="flex w-full gap-2 sm:justify-end">
              {(canConfirm || hasConfirmedAssignment) && (
                <button
                  type="button"
                  disabled={!canConfirm || savingAssignmentId === "confirm-my-assignments"}
                  onClick={() => confirmMyAssignments(responseAssignments.filter((item) => item.canConfirm).map((item) => item.id))}
                  className={`inline-flex min-h-11 w-[calc(50%-0.25rem)] max-w-[300px] flex-1 items-center justify-center gap-2 rounded-lg px-3 text-sm font-semibold disabled:cursor-default ${
                    canConfirm
                      ? "bg-[#896542] text-white disabled:opacity-50"
                      : "border border-green-200 bg-green-50 text-green-700"
                  }`}
                >
                  <CheckCircleIcon className="size-5" />
                  {savingAssignmentId === "confirm-my-assignments"
                    ? "Confirming…"
                    : canConfirm
                      ? "Confirm"
                      : "Confirmed"}
                </button>
              )}
              {requestedSubstitute ? (
                <button
                  type="button"
                  disabled
                  className="inline-flex min-h-11 w-[calc(50%-0.25rem)] max-w-[300px] flex-1 items-center justify-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 text-sm font-semibold text-amber-700"
                >
                  <ExclamationTriangleIcon className="size-5" />
                  Substitute requested
                </button>
              ) : substituteAssignment ? (
                <button
                  type="button"
                  onClick={() =>
                    setSubstitutionForm({
                      assignmentId: substituteAssignment.id,
                      reason: "",
                    })
                  }
                  className="min-h-11 w-[calc(50%-0.25rem)] max-w-[300px] flex-1 rounded-lg border border-orange-300 px-3 text-sm font-semibold text-orange-700"
                >
                  Request Sub
                </button>
              ) : declineableAssignment ? (
                <button
                  type="button"
                  disabled={savingSubstitutionId === declineableAssignment.id}
                  onClick={() => declineAssignment(declineableAssignment.id)}
                  className="min-h-11 w-[calc(50%-0.25rem)] max-w-[300px] flex-1 rounded-lg border border-gray-300 px-3 text-sm font-semibold text-gray-700 disabled:opacity-50"
                >
                  {savingSubstitutionId === declineableAssignment.id
                    ? "Updating…"
                    : "Can’t make it"}
                </button>
              ) : declinedAssignment ? (
                <button
                  type="button"
                  disabled
                  className="inline-flex min-h-11 w-[calc(50%-0.25rem)] max-w-[300px] flex-1 items-center justify-center gap-2 rounded-lg border border-red-200 bg-red-50 px-3 text-sm font-semibold text-red-700"
                >
                  <XCircleIcon className="size-5" />
                  Can’t make it
                </button>
              ) : null}
            </div>
          )}
        </div>
      </footer>
    )
  }

  const people = canDeleteEvent && ["published", "completed"].includes(displayedEvent.status)
    ? rosterPeople(activeResponsibilities, displayedEvent) : []
  const rosterButton = people.length > 0 && (
    <button type="button" disabled={hasUnsavedChanges || isDeletingEvent || Boolean(savingAssignmentId || responsibilityForm)}
      className="min-h-11 rounded-xl border border-[#d8c7b8] px-5 text-sm font-semibold text-[#6f4f34] disabled:opacity-50"
      onClick={() => setRoll(people)}>Roster</button>
  )
  const saveRoster = async entries => {
    const response = await fetch(getFunctionEndpoint("scheduling/events"), {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}` },
      body: JSON.stringify({ action: "save_roster", eventId: displayedEvent.id, entries }),
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.message || "Unable to save roster")
    setRoll(null)
    setMessage(result.message)
    await loadDetails()
  }

  return createPortal(
    <div
      ref={dialogRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-labelledby="ministry-event-details-title"
      className={`fixed inset-0 z-[90] flex flex-col overflow-hidden bg-white print:hidden transition-transform duration-300 ease-out lg:transition-none ${
        isPresented ? "translate-x-0" : "translate-x-full"
      }`}
    >
      <header className="z-10 flex shrink-0 items-center justify-between border-b border-gray-100 bg-white/95 px-4 py-3 backdrop-blur sm:px-6">
        <button
          type="button"
          onClick={closeDetails}
          className="inline-flex items-center gap-2 rounded-lg px-2 py-2 text-sm font-semibold text-[#6f4f34] hover:bg-gray-50"
        >
          <ArrowLeftIcon className="size-5" />
          Schedule
        </button>
        <p className="hidden text-xs font-semibold uppercase tracking-[0.14em] text-[#896542] sm:block">
          {ministryName}
        </p>
        {!roll && !showSignupView && !hasAttendanceRoster && (
          <button type="button" onClick={finishEditing} disabled={Boolean(savingAssignmentId || responsibilityForm)} className="rounded-lg border border-[#d8c7b8] px-3 py-2 text-sm font-semibold text-[#6f4f34]">
            Back to event
          </button>
        )}
        <button
          type="button"
          onClick={closeDetails}
          aria-label="Close event details"
          className="rounded-lg p-2 text-gray-500 hover:bg-gray-50"
        >
          <XMarkIcon className="size-5" />
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain">
      <main className="mx-auto w-11/12 max-w-4xl py-6 sm:py-9">
        {roll && canDeleteEvent ? (
          <EventRoster people={roll} title={eventDisplayName} start={start.getTime()}
            onCancel={() => setRoll(null)} onSave={saveRoster} />
        ) : showSignupView ? (
          <section className="mx-auto max-w-2xl">
            <h1 id="ministry-event-details-title" className="century-font text-3xl text-gray-950 sm:text-4xl">
              {eventDisplayName}
            </h1>
            <VolunteerEventInfo notes={displayedEvent.public_notes} start={start} end={end} location={displayedEvent.location} roomNames={details?.rooms?.map((room) => room.name).join(", ")} />
            {eventDescription && <p className="mt-4 whitespace-pre-line text-sm text-gray-600">{eventDescription}</p>}
            {rsvpDeadline && <p className="mt-3 text-sm text-gray-700"><strong>RSVP deadline</strong> · {formatDutyTime(rsvpDeadline)}</p>}
            {details?.id === displayedEvent.id && details?.canSeeProtectedDetails && privateDetails && displayedEvent.visibility === "private" && (
              <div className="mt-4 space-y-2 whitespace-pre-line text-sm">
                {Object.values(privateDetails).filter(Boolean).map((value, index) => <p key={index}>{value}</p>)}
              </div>
            )}
            {errorMessage && <p role="alert" className="mt-3 text-sm font-semibold text-red-700">{errorMessage}</p>}
            {message && <p role="status" className="mt-3 text-sm font-semibold text-green-800">{message}</p>}
            {!details ? (
              <p role="status" className="mt-3 text-sm text-gray-600">Loading slots…</p>
            ) : roster.length ? (
              <VolunteerTaskList tasks={signupOptions} roster={roster} onToggle={updateTimeSlot} />
            ) : null}
            {substitutionOffers}
            {rosterButton}
            {eventCanChange && (
              <button type="button" onClick={() => { setIsEditingResponsibilities(true) }} className="mt-6 rounded-lg border border-[#d8c7b8] px-4 py-2 text-sm font-semibold text-[#6f4f34]">
                Edit
              </button>
            )}
          </section>
        ) : (
          <>
        <MinistryOrdoReference
          compact
          eventId={displayedEvent.id}
          startTime={displayedEvent.start_time}
        />

        <section className="mt-6">
          <div className="flex items-start justify-between gap-5">
            <div className="min-w-0">
              <div className="flex items-start gap-2">
                <h1
                  id="ministry-event-details-title"
                  className={eventNameDraft !== null
                    ? "sr-only"
                    : "century-font break-words text-3xl leading-tight text-gray-950 sm:text-4xl"}
                >
                  {eventDisplayName}
                </h1>
                {canEditEventName && eventNameDraft === null && (
                  <button
                    type="button"
                    onClick={() => setEventNameDraft(displayedEvent.title || eventDisplayName)}
                    aria-label="Edit event name"
                    title="Edit event name"
                    className="shrink-0 rounded-lg p-2 text-[#6f4f34] hover:bg-[#fbf8f4]"
                  >
                    <PencilSquareIcon className="size-5" />
                  </button>
                )}
              </div>
              {canEditEventName && eventNameDraft !== null && (
                <div className="flex flex-wrap items-end gap-2">
                  <label className="min-w-0 flex-1 text-sm font-semibold text-gray-700">
                    Event name
                    <input
                      autoFocus
                      value={eventNameDraft}
                      maxLength={250}
                      onChange={(changeEvent) => setEventNameDraft(changeEvent.target.value)}
                      className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-base text-gray-950"
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => setEventNameDraft(null)}
                    className="rounded-lg px-3 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-100"
                  >
                    Cancel rename
                  </button>
                </div>
              )}
              {eventDescription && (
                <p className="mt-2 max-w-2xl text-sm leading-relaxed text-gray-600 sm:text-base">
                  {eventDescription}
                </p>
              )}
            </div>
            {renderEventActions("hidden shrink-0 sm:flex")}
          </div>
          {renderParticipantMessageComposer("hidden sm:block")}

          <VolunteerEventInfo notes={canEditNotes ? null : displayedEvent.public_notes} start={start} end={end} location={displayedEvent.location} roomNames={details?.rooms?.map((room) => room.name).join(", ")} />
          {canEditNotes && (
            <EventNotesField value={notesDraft ?? displayedEvent.public_notes ?? ""} onChange={setNotesDraft} />
          )}
          {(rsvpDeadline || canEditRsvpDeadline || canForceRsvpReminder) && (
            <div className="mt-3 text-sm text-gray-700">
              {canEditRsvpDeadline && rsvpDeadlineDraft !== null ? (
                <form onSubmit={saveRsvpDeadline} className="flex flex-wrap items-end gap-2">
                  <label className="font-semibold">
                    RSVP deadline
                    <input type="datetime-local" autoFocus value={rsvpDeadlineDraft}
                      max={toLocalDateTimeInput(new Date(start.getTime() - 1))}
                      onChange={(change) => setRsvpDeadlineDraft(change.target.value)}
                      disabled={isSavingRsvpDeadline}
                      className="mt-1 block rounded-lg border border-gray-300 px-3 py-2 font-normal" />
                  </label>
                  <button type="submit" disabled={isSavingRsvpDeadline || rsvpDeadlineDraft === toLocalDateTimeInput(rsvpDeadline)}
                    className="rounded-lg bg-[#896542] px-3 py-2 font-semibold text-white disabled:opacity-50">
                    {isSavingRsvpDeadline ? "Saving…" : "Save deadline"}
                  </button>
                  {rsvpDeadlineDraft && (
                    <button type="button" disabled={isSavingRsvpDeadline}
                      onClick={() => setRsvpDeadlineDraft("")}
                      className="rounded-lg px-3 py-2 font-semibold hover:bg-gray-100">
                      Clear
                    </button>
                  )}
                  <button type="button" disabled={isSavingRsvpDeadline}
                    onClick={() => setRsvpDeadlineDraft(null)}
                    className="rounded-lg px-3 py-2 font-semibold hover:bg-gray-100">
                    Cancel
                  </button>
                </form>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <span><span className="font-semibold">RSVP deadline</span> · {rsvpDeadline ? formatDutyTime(rsvpDeadline) : "None set"}</span>
                  {canEditRsvpDeadline && (
                    <button type="button" onClick={() => setRsvpDeadlineDraft(toLocalDateTimeInput(rsvpDeadline))}
                      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 font-semibold text-[#6f4f34] hover:bg-[#fbf8f4]">
                      <PencilSquareIcon className="size-4" /> Edit deadline
                    </button>
                  )}
                  {canForceRsvpReminder && (rsvpDeadline || activeResponsibilities.some(item => !isExpectedAttendanceMode(item.assignmentMode))) && (
                    <button type="button" onClick={forceRsvpReminder}
                      disabled={isQueueingRsvpReminder || rsvpReminderQueuedToday}
                      className="inline-flex items-center gap-1 rounded-lg border border-[#d5c2af] px-2 py-1 font-semibold text-[#6f4f34] hover:bg-[#fbf8f4] disabled:opacity-60">
                      <BellAlertIcon className="size-4" />
                      {isQueueingRsvpReminder ? "Queueing…" : rsvpReminderQueuedToday ? "Reminder queued today" : "Force Remind"}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        {errorMessage && (
          <p role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
            {errorMessage}
          </p>
        )}
        {message && (
          <p role="status" className="mt-4 rounded-xl border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
            {message}
          </p>
        )}

        {isEditingResponsibilities && details?.canManageEvent &&
          ["volunteers", "both"].includes(displayedEvent.participation_type) &&
          displayedEvent.visibility !== "private" &&
          ["draft", "published"].includes(displayedEvent.status) && (
            <section className="mt-8 rounded-2xl border border-[#d8c7b8] bg-[#fbf8f4] p-5">
              <div className="flex items-start gap-3">
                <span className="rounded-xl bg-white p-2 text-[#896542]">
                  <LinkIcon className="size-5" />
                </span>
                <div>
                  <p className="text-xs font-semibold uppercase tracking-[0.14em] text-[#896542]">
                    Public volunteers
                  </p>
                  <h2 className="mt-1 century-font text-2xl text-gray-950">
                    Volunteer signup link
                  </h2>
                  <p className="mt-1 text-sm text-gray-600">
                    Share this link so guests can sign up with their name and email or phone.
                  </p>
                </div>
              </div>
              <label className="mt-5 block text-sm font-semibold text-gray-700">
                Public URL
                <div className="mt-2 flex rounded-xl border border-gray-200 bg-white focus-within:border-[#896542]">
                  <span className="hidden items-center border-r border-gray-100 px-3 text-sm text-gray-400 sm:flex">
                    {window.location.origin}/volunteer/
                  </span>
                  <input
                    value={signupCode}
                    onChange={(event) =>
                      setSignupCode(
                        event.target.value
                          .toLowerCase()
                          .replace(/[^a-z0-9-]/g, "-")
                          .replace(/-+/g, "-"),
                      )
                    }
                    minLength={4}
                    maxLength={64}
                    placeholder="Generated automatically when saved"
                    className="h-11 min-w-0 flex-1 rounded-xl px-3 font-normal outline-none"
                  />
                </div>
              </label>
              <fieldset className="mt-5 rounded-xl border border-[#e8ddd3] bg-white p-4">
                <legend className="px-2 text-sm font-semibold text-gray-700">General Volunteer spots</legend>
                <p className="text-sm text-gray-500">Volunteers choose this when their specific task will be assigned by email or during the event.</p>
                <div className="mt-3 flex flex-wrap gap-4">
                  <label className="flex items-center gap-2 text-sm font-semibold text-gray-700"><input type="radio" name="eventGeneralVolunteerCapacity" checked={generalVolunteerUnlimited} onChange={() => setGeneralVolunteerUnlimited(true)} className="size-4 accent-[#896542]" />Unlimited</label>
                  <label className="flex items-center gap-2 text-sm font-semibold text-gray-700"><input type="radio" name="eventGeneralVolunteerCapacity" checked={!generalVolunteerUnlimited} onChange={() => setGeneralVolunteerUnlimited(false)} className="size-4 accent-[#896542]" />Custom limit</label>
                </div>
                {!generalVolunteerUnlimited && (
                  <label className="mt-3 block max-w-48 text-sm font-semibold text-gray-700">Number of spots<input type="number" min="1" max="10000" required value={generalVolunteerLimit} onChange={(event) => setGeneralVolunteerLimit(event.target.value)} className="mt-2 h-11 w-full rounded-xl border border-gray-200 px-3 font-normal" /></label>
                )}
              </fieldset>
              {displayedEvent.signup_code && (
                <a href={volunteerUrl} target="_blank" rel="noreferrer" className="mt-3 block break-all rounded-lg bg-white px-3 py-2 text-sm text-[#6f4f34] underline">
                  {volunteerUrl}
                </a>
              )}
              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={isSavingSignup || (signupCode !== "" && signupCode.length < 4) || !generalVolunteerCapacityValid}
                  onClick={() => configureVolunteerSignup(displayedEvent.signup_open)}
                  className="rounded-lg border border-[#d8c7b8] bg-white px-3 py-2 text-sm font-semibold text-[#6f4f34] disabled:opacity-50"
                >
                  Save link settings
                </button>
                <button
                  type="button"
                  disabled={isSavingSignup || displayedEvent.status !== "published" || (signupCode !== "" && signupCode.length < 4) || !generalVolunteerCapacityValid}
                  onClick={() => configureVolunteerSignup(!displayedEvent.signup_open)}
                  className="rounded-lg bg-[#896542] px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"
                >
                  {displayedEvent.signup_open ? "Close signups" : "Open volunteer signup"}
                </button>
                {displayedEvent.signup_open && volunteerUrl && (
                  <button
                    type="button"
                    onClick={copyVolunteerUrl}
                    className="inline-flex items-center gap-2 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-semibold text-gray-700"
                  >
                    <ClipboardDocumentIcon className="size-4" /> Copy link
                  </button>
                )}
              </div>
              {displayedEvent.status !== "published" && (
                <p className="mt-3 text-xs font-semibold text-amber-700">
                  Save the URL now, then publish the event before opening signups.
                </p>
              )}
            </section>
          )}

        {false && (<div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-[#f4ede6] px-3 py-1 text-xs font-semibold uppercase text-[#896542]">
            {displayedEvent.status}
          </span>
          <span className="rounded-full bg-gray-100 px-3 py-1 text-xs font-semibold uppercase text-gray-500">
            {displayedEvent.participation_type}
          </span>
        </div>
        <h1 id="ministry-event-details-title" className="mt-5 century-font text-4xl leading-tight text-gray-950 sm:text-5xl">
          {displayedEvent.title}
        </h1>
        <p className="mt-4 text-base leading-relaxed text-gray-600 sm:text-lg">
          {displayedEvent.description ||
            "No event description has been added yet."}
        </p>

        {details?.canManageEvent && onClone && (
          <button
            type="button"
            onClick={() => onClone(displayedEvent)}
            className="mt-5 inline-flex items-center gap-2 rounded-xl border border-[#d8c7b8] bg-white px-4 py-2.5 text-sm font-semibold text-[#6f4f34] hover:bg-[#fbf8f4]"
          >
            <DocumentDuplicateIcon className="size-5" />
            Clone and modify
          </button>
        )}

        {canMessageParticipants && (
          <div className="mt-5">
            <button
              type="button"
              onClick={() => setShowParticipantMessage((open) => !open)}
              className="inline-flex items-center gap-2 rounded-xl border border-[#d8c7b8] bg-white px-4 py-2.5 text-sm font-semibold text-[#6f4f34] hover:bg-[#fbf8f4]"
            >
              {showParticipantMessage ? <XMarkIcon className="size-5" /> : <EnvelopeIcon className="size-5" />}
              {showParticipantMessage ? "Cancel message" : "Message participants"}
            </button>
            {showParticipantMessage && (
              <form onSubmit={sendParticipantMessage} className="mt-3 space-y-3 rounded-2xl border border-gray-200 bg-[#fbf8f4] p-4">
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="text-sm font-semibold text-gray-700">
                    Type
                    <select
                      value={participantMessage.messageType}
                      onChange={(changeEvent) => setParticipantMessage((current) => ({
                        ...current,
                        messageType: changeEvent.target.value,
                        subject: changeEvent.target.value === "alert" ? "" : current.subject,
                      }))}
                      className="mt-1 h-10 w-full rounded-lg border border-gray-200 bg-white px-3 font-normal"
                    >
                      <option value="email">Email</option>
                      <option value="alert">Alert</option>
                    </select>
                  </label>
                  {participantMessage.messageType === "email" && (
                    <label className="text-sm font-semibold text-gray-700">
                      Subject
                      <input
                        value={participantMessage.subject}
                        onChange={(changeEvent) => setParticipantMessage((current) => ({ ...current, subject: changeEvent.target.value }))}
                        required
                        maxLength={250}
                        className="mt-1 h-10 w-full rounded-lg border border-gray-200 bg-white px-3 font-normal"
                      />
                    </label>
                  )}
                </div>
                <label className="block text-sm font-semibold text-gray-700">
                  Message
                  <textarea
                    value={participantMessage.body}
                    onChange={(changeEvent) => setParticipantMessage((current) => ({ ...current, body: changeEvent.target.value }))}
                    required
                    maxLength={participantMessage.messageType === "alert" ? 200 : undefined}
                    rows={4}
                    className="mt-1 w-full rounded-lg border border-gray-200 bg-white px-3 py-2 font-normal"
                  />
                </label>
                <button
                  type="submit"
                  disabled={isSendingParticipantMessage}
                  className="inline-flex items-center gap-2 rounded-lg bg-[#896542] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
                >
                  <PaperAirplaneIcon className="size-4" />
                  {isSendingParticipantMessage ? "Sending…" : "Send to participants"}
                </button>
              </form>
            )}
          </div>
        )}

        {prioryConflictCount > 0 && (
          <section role="alert" className="mt-6 rounded-2xl bg-orange-500 p-5 text-white">
            <div className="flex items-start gap-3">
              <ExclamationTriangleIcon className="mt-0.5 h-6 w-6 shrink-0" aria-hidden="true" />
              <div>
                <h2 className="font-semibold">Priory schedule conflict</h2>
                <p className="mt-1 text-sm text-white/90">
                  {prioryConflictCount} priest assignment{prioryConflictCount === 1 ? " is" : "s are"} no longer covered by this mission&apos;s current Priory allocation. The event and its history were preserved; a Priest Ministry administrator must resolve it.
                </p>
              </div>
            </div>
          </section>
        )}

        {displayedEvent.visibility === "private" && (
          <section className="mt-8 rounded-2xl border border-[#d8c7b8] bg-[#fbf8f4] p-5">
            <p className="text-xs font-semibold uppercase tracking-[0.14em] text-[#896542]">
              Private Priest appointment
            </p>
            {!details?.canSeeProtectedDetails ? (
              <p className="mt-2 text-sm text-gray-600">
                Personal details are restricted to the assigned priest and Priest Ministry administrators.
              </p>
            ) : privateDetails ? (
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                {[
                  ["Person", "personName", "text"],
                  ["Telephone", "phone", "tel"],
                  ["Address", "address", "text"],
                ].map(([label, key, type]) => (
                  <label key={key} className={key === "address" ? "sm:col-span-2 text-sm font-semibold text-gray-700" : "text-sm font-semibold text-gray-700"}>
                    {label}
                    <input
                      type={type}
                      value={privateDetails[key]}
                      readOnly={!canManagePrivateDetails}
                      onChange={(changeEvent) => setPrivateDetails((current) => ({ ...current, [key]: changeEvent.target.value }))}
                      className="mt-2 h-11 w-full rounded-xl border border-gray-200 bg-white px-3 font-normal read-only:bg-gray-50"
                    />
                  </label>
                ))}
                {[
                  ["Instructions", "instructions"],
                  ["Private notes", "privateNotes"],
                ].map(([label, key]) => (
                  <label key={key} className="text-sm font-semibold text-gray-700 sm:col-span-2">
                    {label}
                    <textarea
                      value={privateDetails[key]}
                      readOnly={!canManagePrivateDetails}
                      onChange={(changeEvent) => setPrivateDetails((current) => ({ ...current, [key]: changeEvent.target.value }))}
                      className="mt-2 min-h-24 w-full rounded-xl border border-gray-200 bg-white p-3 font-normal read-only:bg-gray-50"
                    />
                  </label>
                ))}
                {canManagePrivateDetails && (
                  <button
                    type="button"
                    disabled={isSavingPrivateDetails}
                    onClick={savePrivateDetails}
                    className="w-fit rounded-lg bg-[#896542] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
                  >
                    {isSavingPrivateDetails ? "Updating…" : "Update private details"}
                  </button>
                )}
              </div>
            ) : null}
          </section>
        )}

        {errorMessage && (
          <p
            role="alert"
            className="mt-5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          >
            {errorMessage}
          </p>
        )}
        {message && (
          <p
            role="status"
            className="mt-5 rounded-xl border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800"
          >
            {message}
          </p>
        )}

        <div className="mt-8">
          <MinistryOrdoReference
            eventId={displayedEvent.id}
            startTime={displayedEvent.start_time}
          />
        </div>



        <div className="mt-8 grid gap-3 sm:grid-cols-2">
          <div className="flex gap-3 rounded-2xl border border-gray-100 p-4">
            <CalendarDaysIcon className="size-6 shrink-0 text-[#896542]" />
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                Date
              </p>
              <p className="mt-1 font-semibold text-gray-900">
                {new Intl.DateTimeFormat("en-US", {
                  weekday: "long",
                  month: "long",
                  day: "numeric",
                  year: "numeric",
                }).format(start)}
              </p>
            </div>
          </div>
          <div className="flex gap-3 rounded-2xl border border-gray-100 p-4">
            <ClockIcon className="size-6 shrink-0 text-[#896542]" />
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                Time
              </p>
              <p className="mt-1 font-semibold text-gray-900">
                {new Intl.DateTimeFormat("en-US", {
                  hour: "numeric",
                  minute: "2-digit",
                }).format(start)}{" "}
                –{" "}
                {new Intl.DateTimeFormat("en-US", {
                  hour: "numeric",
                  minute: "2-digit",
                }).format(end)}
              </p>
            </div>
          </div>
          <div className="flex gap-3 rounded-2xl border border-gray-100 p-4 sm:col-span-2">
            <MapPinIcon className="size-6 shrink-0 text-[#896542]" />
            <div>
              <p className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                Location
              </p>
              <p className="mt-1 font-semibold text-gray-900">
                {displayedEvent.location || "Location not set"}
              </p>
              {details?.rooms?.length > 0 && (
                <p className="mt-1 text-sm text-gray-500">
                  Rooms: {details.rooms.map((room) => room.name).join(", ")}
                </p>
              )}
            </div>
          </div>
        </div>

        {substitutionOffers}
        <section className="mt-10 border-t border-gray-100 pt-8">
          {isEditingResponsibilities && details?.canManageEvent && (
            <div className="mb-7 rounded-2xl border border-[#d8c7b8] bg-[#fbf8f4] p-5">
              <p className="text-xs font-semibold uppercase tracking-[0.14em] text-[#896542]">
                Pre-publication review
              </p>
              <h2 className="mt-2 century-font text-2xl text-gray-950">
                Schedule readiness
              </h2>
              <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-5">
                {[
                  ["Shortages", readiness.shortages],
                  ["Backup options", readiness.backups],
                  ["Conflicts", readiness.conflicts],
                  ["Overrides", readiness.overrides],
                  ["Change requests", readiness.changeRequests],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-xl bg-white p-3 text-center">
                    <p className="text-2xl font-semibold text-gray-900">{value}</p>
                    <p className="mt-1 text-xs text-gray-500">{label}</p>
                  </div>
                ))}
              </div>
              <p className="mt-4 text-sm text-gray-600">
                Review shortages, overlapping assignments, event-only overrides,
                and the available backup pool before publishing.
              </p>
            </div>
          )}
          <p className="text-xs font-semibold uppercase tracking-[0.14em] text-[#896542]">
            Participating ministries
          </p>
          <h2 className="mt-2 century-font text-2xl text-gray-950">
            Included in this event
          </h2>
          {isLoading ? (
            <p className="mt-4 text-sm text-gray-500">
              Loading responsibilities...
            </p>
          ) : details?.ministries?.length ? (
            <div className="mt-5 grid gap-3 sm:grid-cols-2">
              {details.ministries.map((ministry) => (
                <article
                  key={ministry.ministryId}
                  className="rounded-2xl border border-gray-100 bg-white p-4"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="font-semibold text-gray-900">
                        {ministry.ministryName}
                      </h3>
                      <p className="mt-1 text-xs text-gray-500">
                        Responsibilities and assignments update with the event.
                      </p>
                    </div>
                    {ministry.isRequired && (
                      <span className="rounded-full bg-[#f4ede6] px-2 py-1 text-[10px] font-semibold uppercase text-[#896542]">
                        Required
                      </span>
                    )}
                  </div>
                </article>
              ))}
            </div>
          ) : null}
        </section>
        </div>)}

        <section className="mt-7">
          {eventCanChange && adminIssueCount > 0 && (
            <div className="mb-5 rounded-xl border border-orange-300 bg-orange-50 p-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <p className="text-xs font-bold uppercase tracking-[0.14em] text-orange-700">
                    Admin attention required
                  </p>
                  <h2 className="mt-1 font-semibold text-gray-950">
                    {adminIssueCount} {adminIssueCount === 1 ? "issue" : "issues"} to resolve
                  </h2>
                </div>
                <ExclamationTriangleIcon className="size-6 shrink-0 text-orange-600" />
              </div>
              <div className="mt-3 flex flex-wrap gap-2 text-xs font-semibold">
                {adminIssues.requests > 0 && <span className="rounded-full bg-white px-2.5 py-1 text-red-700">{adminIssues.requests} change {adminIssues.requests === 1 ? "request" : "requests"}</span>}
                {adminIssues.shortages > 0 && <span className="rounded-full bg-white px-2.5 py-1 text-orange-700">{adminIssues.shortages} unfilled</span>}
                {adminIssues.conflicts > 0 && <span className="rounded-full bg-white px-2.5 py-1 text-amber-700">{adminIssues.conflicts} {adminIssues.conflicts === 1 ? "conflict" : "conflicts"}</span>}
              </div>
            </div>
          )}
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs font-semibold uppercase tracking-[0.14em] text-[#896542]">
              Responsibilities
            </p>
            {eventCanChange && (
              <button
                type="button"
                onClick={isEditingResponsibilities ? finishEditing : () => setIsEditingResponsibilities(true)}
                disabled={Boolean(savingAssignmentId || responsibilityForm)}
                className="rounded-lg border border-[#d8c7b8] bg-white px-4 py-2 text-xs font-semibold uppercase tracking-wide text-[#6f4f34] hover:bg-[#fbf8f4]"
              >
                {isEditingResponsibilities ? "Done" : "Edit"}
              </button>
            )}
          </div>
          {details?.assignmentVisibilityRestricted && (
            <p className="mt-2 max-w-xl text-sm text-gray-500">
              Ministry assignments are visible only when the active profile belongs to that ministry.
            </p>
          )}

          {showAssignmentControls && eventCanChange && !responsibilityForm && (
              <div className="mt-4 flex flex-wrap gap-2">
                {details?.participation_type !== "volunteers" && (
                  <>
                    <button
                      type="button"
                      onClick={autoAssign}
                      className="rounded-lg bg-orange-500 px-3 py-2 text-sm font-semibold text-white"
                    >
                      Automate
                    </button>
                    {details?.recurrence_group_id && (
                      <button
                        type="button"
                        onClick={previewMatchingConflicts}
                        disabled={savingAssignmentId === "matching-preview"}
                        className="rounded-lg border border-orange-500 bg-white px-3 py-2 text-sm font-semibold text-orange-600 disabled:opacity-50"
                      >
                        {savingAssignmentId === "matching-preview"
                          ? "Checking…"
                          : "Apply to matching conflicts"}
                      </button>
                    )}
                  </>
                )}
                <button
                  type="button"
                  onClick={startAddingResponsibility}
                  className="inline-flex items-center gap-2 rounded-lg bg-[#896542] px-3 py-2 text-sm font-semibold text-white hover:bg-[#6f4f34]"
                >
                  <PlusIcon className="size-4" />
                  Add responsibility
                </button>
              </div>
          )}

          {matchingConflictPreview && (
            <div className="mt-4 rounded-xl border border-orange-200 bg-orange-50 p-4">
              <p className="font-semibold text-gray-900">
                Apply this {matchingConflictPreview.responsibilityName} change to matching dates?
              </p>
              <p className="mt-1 text-sm text-gray-600">
                {matchingConflictPreview.eligible.length} future schedule
                {matchingConflictPreview.eligible.length === 1 ? "" : "s"} can use this member.
                {matchingConflictPreview.skipped.length > 0 &&
                  ` ${matchingConflictPreview.skipped.length} will remain unchanged because the member is unavailable, already scheduled, below the required level, or the position is filled.`}
              </p>
              {matchingConflictPreview.eligible.length > 0 && (
                <ul className="mt-3 max-h-40 space-y-1 overflow-y-auto text-sm text-gray-700">
                  {matchingConflictPreview.eligible.map((item) => (
                    <li key={item.eventId}>
                      {new Intl.DateTimeFormat("en-US", {
                        weekday: "short",
                        month: "short",
                        day: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                      }).format(new Date(item.startTime))} — {item.title}
                    </li>
                  ))}
                </ul>
              )}
              <div className="mt-4 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={applyMatchingConflicts}
                  disabled={
                    matchingConflictPreview.eligible.length === 0 ||
                    savingAssignmentId === "matching-apply"
                  }
                  className="rounded-lg bg-orange-500 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"
                >
                  {savingAssignmentId === "matching-apply"
                    ? "Applying…"
                    : "Save and apply"}
                </button>
                <button
                  type="button"
                  onClick={() => setMatchingConflictPreview(null)}
                  className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-semibold text-gray-700"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {responsibilityForm && (
            <form
              onSubmit={saveResponsibility}
              className="mt-5 rounded-xl border border-gray-100 p-4"
            >
              <div className="grid gap-3 sm:grid-cols-2">
                {formMode === "standard" && (<label className="text-sm font-semibold text-gray-700">
                  Responsibility
                  <input
                    value={responsibilityForm.name}
                    onChange={(event) =>
                      updateResponsibilityField("name", event.target.value)
                    }
                    required
                    className="mt-2 h-10 w-full rounded-lg border border-gray-200 px-3 font-normal outline-none focus:border-[#896542]"
                  />
                </label>)}
                <label className="text-sm font-semibold text-gray-700">
                  Who can fill this?
                  <select
                    value={responsibilityForm.ministryId}
                    onChange={(event) => {
                      const ministryId = event.target.value
                      setResponsibilityForm((current) => ({
                        ...current,
                        ministryId,
                        requiredLevelId: "",
                        requiredGroupId: "",
                        groupAttendance: false,
                        assignmentMode: ministryId === "public_volunteers" ? "standard" : current.assignmentMode,
                      }))
                    }}
                    required
                    disabled={Boolean(
                      responsibilityForm.responsibilityId,
                    )}
                    className="mt-2 h-10 w-full rounded-lg border border-gray-200 bg-white px-3 font-normal disabled:bg-gray-50"
                  >
                    {(canAddPublicVolunteer || editingPublicVolunteer) && (
                      <option value="public_volunteers">Public volunteers</option>
                    )}
                    {manageableMinistries.map((ministry) => (
                      <option
                        key={ministry.ministryId}
                        value={ministry.ministryId}
                      >
                        {ministry.ministryName}
                      </option>
                    ))}
                  </select>
                </label>
                {formMode === "standard" && (<label className="text-sm font-semibold text-gray-700">
                  Type
                  <select
                    value={responsibilityForm.responsibilityType}
                    onChange={(event) =>
                      updateResponsibilityField(
                        "responsibilityType",
                        event.target.value,
                      )
                    }
                    className="mt-2 h-10 w-full rounded-lg border border-gray-200 bg-white px-3 font-normal"
                  >
                    <option value="position">Position</option>
                    <option value="task">Task</option>
                    {editingPublicVolunteer && <option value="open">Open</option>}
                    <option value="food">Food or supply</option>
                    <option value="time_slot">Time slot</option>
                  </select>
                </label>)}
                {(editingPublicVolunteer || responsibilityForm.responsibilityType === "time_slot") && <VolunteerFields item={responsibilityForm} change={updateResponsibilityField} />}
                {!editingPublicVolunteer && (
                <label className="text-sm font-semibold text-gray-700">
                  Assignment mode
                  <select
                    value={formMode}
                    onChange={(event) => {
                      const mode = event.target.value
                      setResponsibilityForm(current => changeAttendanceMode(current, mode))
                    }}
                    className="mt-2 h-10 w-full rounded-lg border border-gray-200 bg-white px-3 font-normal"
                  >
                    <option value="standard">Specific position</option>
                    <option value="all_available_members">All ministry members</option>
                    <option value="all_group_members" disabled={!formGroups.length}>All group members</option>
                    <option value="all_active_members">Expected all active members (Super Admin)</option>
                    {displayedEvent.source_event_id && (
                      <option value="source_event_assignees">Expected source event roster</option>
                    )}
                  </select>
                </label>
                )}
                {formMode === "standard" && responsibilityForm.responsibilityType !== "time_slot" && (
                <label className="text-sm font-semibold text-gray-700">
                  Quantity
                  <input
                    type="number"
                    min="1"
                    max="100"
                    value={responsibilityForm.quantityNeeded}
                    onChange={(event) =>
                      updateResponsibilityField(
                        "quantityNeeded",
                        Number(event.target.value),
                      )
                    }
                    required
                    disabled={isExpectedAttendanceMode(responsibilityForm.assignmentMode)}
                    className="mt-2 h-10 w-full rounded-lg border border-gray-200 px-3 font-normal"
                  />
                </label>
                )}
                {!editingPublicVolunteer && (
                <label className="text-sm font-semibold text-gray-700">
                  Minimum ministry level
                  <select
                    value={responsibilityForm.requiredLevelId || ""}
                    onChange={(event) =>
                      updateResponsibilityField(
                        "requiredLevelId",
                        event.target.value,
                      )
                    }
                    className="mt-2 h-10 w-full rounded-lg border border-gray-200 bg-white px-3 font-normal"
                  >
                    <option value="">No level required</option>
                    {(details?.levels || [])
                      .filter(
                        (level) =>
                          level.ministryId ===
                          responsibilityForm.ministryId,
                      )
                      .map((level) => (
                        <option key={level.id} value={level.id}>
                          Level {level.rankOrder} · {level.name}
                        </option>
                      ))}
                  </select>
                </label>
                )}
                {(formMode === "standard" || formMode === "all_group_members") && formGroups.length > 0 && (
                  <label className="text-sm font-semibold text-gray-700">
                    Required group
                    <select
                      required={formMode === "all_group_members"}
                      value={responsibilityForm.requiredGroupId || ""}
                      onChange={(event) =>
                        updateResponsibilityField(
                          "requiredGroupId",
                          event.target.value,
                        )
                      }
                      className="mt-2 h-10 w-full rounded-lg border border-gray-200 bg-white px-3 font-normal"
                    >
                      <option value="" disabled={formMode === "all_group_members"}>{formMode === "all_group_members" ? "Choose group" : "No group required"}</option>
                      {formGroups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
                    </select>
                  </label>
                )}
                <label className="text-sm font-semibold text-gray-700">
                  {responsibilityForm.responsibilityType === "time_slot" ? "Minutes after event start" : "Time offset"}
                  {responsibilityForm.responsibilityType === "time_slot" ? (
                    <input type="number" min="0" max="10080"
                      value={responsibilityForm.relativeStartMinutes}
                      onChange={(event) => updateResponsibilityField("relativeStartMinutes", Number(event.target.value))}
                      className="mt-2 h-10 w-full rounded-lg border border-gray-200 px-3 font-normal"
                    />
                  ) : <select
                    value={responsibilityForm.relativeStartMinutes}
                    onChange={(event) =>
                      updateResponsibilityField(
                        "relativeStartMinutes",
                        Number(event.target.value),
                      )
                    }
                    className="mt-2 h-10 w-full rounded-lg border border-gray-200 px-3 font-normal"
                  >
                    <option value="0">At event start</option>
                    <option value="-15">-15m</option>
                    <option value="-30">-30m</option>
                    <option value="-45">-45m</option>
                    <option value="-60">-1h</option>
                    <option value="-120">-2h</option>
                  </select>}
                </label>
                <label className="text-sm font-semibold text-gray-700 sm:col-span-2">
                  {editingPublicVolunteer ? "Description on the public signup page" : "Instructions"}
                  <input
                    value={responsibilityForm.instructions}
                    onChange={(event) =>
                      updateResponsibilityField(
                        "instructions",
                        event.target.value,
                      )
                    }
                    className="mt-2 h-10 w-full rounded-lg border border-gray-200 px-3 font-normal"
                  />
                </label>
                <div className="flex flex-wrap gap-4 sm:col-span-2">
                  {!editingPublicVolunteer && formMode === "standard" && (
                  <label className="flex items-center gap-2 text-sm text-gray-600">
                    <input
                      type="checkbox"
                      checked={responsibilityForm.isRequired}
                      onChange={(event) =>
                        updateResponsibilityField(
                          "isRequired",
                          event.target.checked,
                        )
                      }
                      className="size-4 accent-[#896542]"
                    />
                    Required responsibility
                  </label>
                  )}
                  {editingPublicVolunteer && (
                  <label className="flex items-center gap-2 text-sm text-gray-600">
                    <input
                      type="checkbox"
                      checked={responsibilityForm.approvalRequired}
                      onChange={(event) =>
                        updateResponsibilityField(
                          "approvalRequired",
                          event.target.checked,
                        )
                      }
                      className="size-4 accent-[#896542]"
                    />
                    Leader approval required
                  </label>
                  )}
                  {!editingPublicVolunteer && formMode === "standard" && (
                  <label className="flex items-center gap-3 text-sm font-semibold text-gray-600">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={responsibilityForm.substitutionAllowed !== false}
                      aria-label="Allow member substitution"
                      onClick={() =>
                        updateResponsibilityField(
                          "substitutionAllowed",
                          responsibilityForm.substitutionAllowed === false,
                        )
                      }
                      className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
                        responsibilityForm.substitutionAllowed !== false
                          ? "bg-orange-500"
                          : "bg-gray-300"
                      }`}
                    >
                      <span
                        className={`absolute left-0 top-0.5 size-5 rounded-full bg-white shadow transition-transform ${
                          responsibilityForm.substitutionAllowed !== false
                            ? "translate-x-5"
                            : "translate-x-0.5"
                        }`}
                      />
                    </button>
                    SUB
                  </label>
                  )}
                </div>
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                {responsibilityForm.responsibilityId &&
                displayedEvent.recurrence_group_id ? (
                  <>
                    <button
                      type="submit"
                      name="updateScope"
                      value="this_event"
                      disabled={isSavingResponsibility}
                      className="rounded-lg border border-[#896542] bg-white px-4 py-2 text-sm font-semibold text-[#6f4f34] hover:bg-[#f8f4ef] disabled:opacity-50"
                    >
                      {isSavingResponsibility
                        ? "Saving..."
                        : "Update current event"}
                    </button>
                    <button
                      type="submit"
                      name="updateScope"
                      value="this_and_future"
                      disabled={isSavingResponsibility}
                      className="rounded-lg bg-[#896542] px-4 py-2 text-sm font-semibold text-white hover:bg-[#6f4f34] disabled:opacity-50"
                    >
                      {isSavingResponsibility
                        ? "Saving..."
                        : "Update all future events"}
                    </button>
                  </>
                ) : (
                  <button
                    type="submit"
                    disabled={isSavingResponsibility}
                    className="rounded-lg bg-[#896542] px-4 py-2 text-sm font-semibold text-white hover:bg-[#6f4f34] disabled:opacity-50"
                  >
                    {isSavingResponsibility
                      ? "Saving..."
                      : responsibilityForm.responsibilityId
                        ? "Update responsibility"
                        : "Add responsibility"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setResponsibilityForm(null)}
                  disabled={isSavingResponsibility}
                  className="rounded-lg border border-gray-200 px-4 py-2 text-sm font-semibold text-gray-600 hover:border-[#C1A387]"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}

          {isLoading && (
            <div
              role="status"
              aria-label="Loading assignments"
              className="mt-5 space-y-3"
            >
              {[0, 1, 2].map((item) => (
                <div
                  key={item}
                  className="animate-pulse rounded-xl border border-gray-100 p-4"
                >
                  <div className="h-5 w-2/5 rounded bg-gray-200" />
                  <div className="mt-3 h-4 w-3/4 rounded bg-gray-100" />
                  <div className="mt-4 flex gap-2">
                    <div className="h-9 flex-1 rounded-lg bg-[#f4ede6]" />
                    <div className="h-9 w-20 rounded-lg bg-gray-100" />
                  </div>
                </div>
              ))}
              <span className="sr-only">Loading assignments…</span>
            </div>
          )}

          {!isLoading && (<div className="mt-5 space-y-6">
            {Object.entries(groupedResponsibilities).map(
              ([ministryId, group]) => (
                <div key={ministryId}>
                  <h3 className="font-semibold text-[#6f4f34]">
                    {group.ministryName}
                  </h3>
                  <div className="mt-3 space-y-2">
                    {group.items.map((responsibility) => {
                      const canManage = Boolean(responsibility.canManage)
                      const isAttendanceRoster = isExpectedAttendanceMode(
                        responsibility.assignmentMode,
                      )
                      const visibleAssignments = (responsibility.assignments || []).filter(
                        (assignment) => assignment.status !== "replaced",
                      ).sort((first, second) =>
                        assignmentResponseOrder(first) - assignmentResponseOrder(second) ||
                        `${first.lastName || ""} ${first.firstName || ""}`.localeCompare(
                          `${second.lastName || ""} ${second.firstName || ""}`,
                        ),
                      )
                      return (
                        <article
                          key={responsibility.id}
                          className="flex flex-col gap-3 border-t border-gray-100 py-4 first:border-t-0 sm:flex-row sm:items-start"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <p className="font-semibold text-gray-900">
                                {rosterHeading(responsibility)}
                              </p>
                              {!isAttendanceRoster &&
                                !responsibility.summaryOnly &&
                                !responsibility.templateResponsibilityId && (
                                <span className="rounded-full bg-[#f4ede6] px-2 py-1 text-[10px] font-semibold uppercase text-[#896542]">
                                  Event only
                                </span>
                              )}
                            </div>
                            {!isAttendanceRoster && !responsibility.summaryOnly && (
                            <p className="mt-1 text-sm text-gray-500">
                              {`${responsibility.responsibilityType.replaceAll("_", " ")} · ${responsibility.assignedQuantity}/${responsibility.unlimitedCapacity ? "Unlimited" : responsibility.quantityNeeded} assigned`}
                              {responsibility.requiredGroupName && ` · ${responsibility.requiredGroupName}`}
                              {responsibility.requiredLevelName
                                ? ` · Requires ${responsibility.requiredLevelName} or higher`
                                : ""}
                            </p>
                            )}
                            {responsibility.responsibilityType === "time_slot" && responsibility.dutyStartTime && (
                              <p className="mt-1 text-sm text-gray-600">
                                {formatDutyTime(responsibility.dutyStartTime)} – {formatDutyTime(responsibility.dutyEndTime)}
                              </p>
                            )}
                            {(responsibility.canClaimSlot || responsibility.slotClaimed) && (
                              <div className="mt-2">{renderSlotToggle(responsibility)}</div>
                            )}
                            {responsibility.instructions && (
                              <p className="mt-1 text-sm text-gray-500">
                                {responsibility.instructions}
                              </p>
                            )}
                            {visibleAssignments.length > 0 && (
                              <div className="mt-3 border-b border-gray-100">
                                {visibleAssignments.map(
                                  (assignment) => {
                                    const isUnavailable = isUnavailableAssignment(
                                      assignment.status,
                                    )
                                    const isSubstitutePending =
                                      !isUnavailable &&
                                      assignment.substitutionRequest?.status === "pending"
                                    const isConfirmed =
                                      !isUnavailable &&
                                      !isSubstitutePending &&
                                      (isConfirmedAssignment(assignment) || (isAttendanceRoster && !rsvpDeadline))
                                    return (
                                    <div
                                      key={assignment.id}
                                      className={`flex flex-wrap items-center gap-2 border-t border-gray-100 py-2.5 text-sm ${
                                        isUnavailable ? "text-red-700" : "text-gray-800"
                                      }`}
                                    >
                                      {isUnavailable ? (
                                        <XCircleIcon
                                          className="size-5 shrink-0 text-red-600"
                                          aria-label="Can’t make it"
                                        />
                                      ) : isSubstitutePending ? (
                                        <ExclamationTriangleIcon
                                          className="size-5 shrink-0 text-amber-500"
                                          aria-label="Substitute requested"
                                        />
                                      ) : (
                                        <CheckCircleIcon
                                          className={`size-5 shrink-0 ${
                                            isConfirmed ? "text-green-600" : "text-gray-300"
                                          }`}
                                          aria-label={isConfirmed ? "Confirmed" : "Not confirmed"}
                                        />
                                      )}
                                      <span className="font-semibold">
                                        {assignment.firstName} {assignment.lastName}
                                        {assignment.quantity > 1 && ` × ${assignment.quantity}`}
                                        {assignment.contribution && ` — ${assignment.contribution}`}
                                      </span>
                                      {canManage && isAttendanceRoster && !isSubstitutePending &&
                                        ["pending", "assigned", "confirmed"].includes(assignment.status) &&
                                        !["cancelled", "completed", "archived"].includes(displayedEvent.status) && (
                                        <button type="button"
                                          className="ml-auto rounded-lg border border-red-200 px-3 py-2 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
                                          disabled={Boolean(savingSubstitutionId)}
                                          onClick={() => {
                                            if (window.confirm(`Mark ${assignment.firstName} ${assignment.lastName} as not coming for ${rosterHeading(responsibility)} at this event?`)) {
                                              declineAssignment(assignment.id, true)
                                            }
                                          }}
                                        >Not coming</button>
                                      )}
                                      {isUnavailable && (
                                        <span className="text-xs font-semibold text-red-600">
                                          Can’t make it
                                        </span>
                                      )}
                                      {assignment.isVolunteer && canManage && (
                                        <span className="w-full text-[11px] text-gray-600">
                                          Volunteer{assignment.volunteerEmail && ` · ${assignment.volunteerEmail}`}{assignment.volunteerPhone && ` · ${assignment.volunteerPhone}`}
                                        </span>
                                      )}
                                      {assignment.conflictCount > 0 && (
                                        <span className="rounded-full bg-red-100 px-2 py-1 text-red-700">
                                          Schedule conflict
                                        </span>
                                      )}
                                      {isSubstitutePending && (
                                        <span className="text-xs font-semibold text-amber-700">
                                          {responsibility.substitutionAllowed
                                            ? "Substitute requested"
                                            : "Admin change requested"}
                                        </span>
                                      )}
                                      {assignment.substitutionRequest?.reason && (
                                        <span className="w-full text-gray-600">
                                          Comment: {assignment.substitutionRequest.reason}
                                        </span>
                                      )}
                                      {assignment.serviceOutcome && (
                                        <span className="rounded-full bg-white px-2 py-1">
                                          {assignment.serviceOutcome.replaceAll("_", " ")}
                                        </span>
                                      )}
                                      {canManage && eventHasStarted && (
                                        <select
                                          aria-label={`Service outcome for ${assignment.firstName} ${assignment.lastName}`}
                                          value={assignment.serviceOutcome || ""}
                                          disabled={savingAssignmentId === assignment.id}
                                          onChange={(event) =>
                                            recordServiceOutcome(
                                              assignment,
                                              event.target.value,
                                            )
                                          }
                                          className="ml-auto h-8 rounded-lg border border-[#d8c7b8] bg-white px-2 text-xs"
                                        >
                                          <option value="">Record outcome</option>
                                          <option value="served">Served</option>
                                          <option value="no_show">No-show</option>
                                          <option value="substitute_served">Substitute served</option>
                                          <option value="excused">Excused</option>
                                        </select>
                                      )}
                                    </div>
                                    )
                                  },
                                )}
                              </div>
                            )}
                            {canManage &&
                              showAssignmentControls &&
                              eventCanChange &&
                              !responsibility.isPublicAssignment &&
                              responsibility.status !== "cancelled" && (
                                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                                  {Array.from(
                                    { length: responsibility.quantityNeeded },
                                    (_, index) => {
                                      const slotKey = `${responsibility.id}:${index}`
                                      const selection = assignmentSelections[slotKey] || {
                                        assignmentId: "",
                                        userId: "",
                                      }
                                      const currentAssignment = responsibility.assignments?.find(
                                        (assignment) => assignment.id === selection.assignmentId,
                                      )
                                      const candidates = [...(responsibility.availableMembers || [])]
                                      if (
                                        currentAssignment &&
                                        !candidates.some(
                                          (candidate) => candidate.userId === currentAssignment.userId,
                                        )
                                      ) {
                                        candidates.unshift({
                                          userId: currentAssignment.userId,
                                          firstName: currentAssignment.firstName,
                                          lastName: currentAssignment.lastName,
                                          highestLevelName: "",
                                        })
                                      }
                                      return (
                                        <label key={slotKey} className="text-xs font-semibold text-gray-600">
                                          Position {index + 1}
                                          <select
                                            aria-label={`${responsibility.name}, position ${index + 1}`}
                                            value={selection.userId}
                                            onChange={(event) =>
                                              updateAssignmentSlot(slotKey, event.target.value)
                                            }
                                            className="mt-1 h-10 w-full rounded-lg border border-gray-200 bg-white px-3 text-sm font-normal"
                                          >
                                            <option value="">LEAVE BLANK</option>
                                            {candidates.map((member) => (
                                              <option
                                                key={member.userId}
                                                value={member.userId}
                                                disabled={
                                                  member.userId !== selection.userId &&
                                                  overlapsSelection(assignmentSelections, responsibility, slotKey, member.userId)
                                                }
                                              >
                                                {member.firstName} {member.lastName}
                                                {member.highestLevelName
                                                  ? ` · ${member.highestLevelName}`
                                                  : ""}
                                                {member.servingPreference && member.servingPreference !== "not_specified"
                                                  ? ` · ${servingPreferenceLabels[member.servingPreference] || member.servingPreference.replaceAll("_", " ")}`
                                                  : ""}
                                                {member.reliability
                                                  ? ` · Reliability ${member.reliability.score}${member.reliability.needsFollowUp ? " · FOLLOW UP" : ""}`
                                                  : ""}
                                              </option>
                                            ))}
                                          </select>
                                        </label>
                                      )
                                    },
                                  )}
                                </div>
                              )}
                          </div>
                          <div className="flex items-center gap-2 self-start sm:self-auto">
                            {canManage &&
                              showAssignmentControls &&
                              eventCanChange &&
                              responsibility.status !== "cancelled" && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      startEditingResponsibility(
                                        responsibility,
                                      )
                                    }
                                    aria-label={`Edit ${responsibility.name}`}
                                    className="rounded-lg border border-gray-200 p-2 text-gray-600 hover:border-[#C1A387] hover:text-[#896542]"
                                  >
                                    <PencilSquareIcon className="size-4" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      cancelResponsibility(responsibility)
                                    }
                                    disabled={isSavingResponsibility}
                                    aria-label={`Cancel ${responsibility.name}`}
                                    className="rounded-lg p-2 text-gray-400 hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
                                  >
                                    <TrashIcon className="size-4" />
                                  </button>
                                </>
                              )}
                            {showAssignmentControls && (
                              <span className="rounded-full bg-gray-100 px-2 py-1 text-xs uppercase text-gray-500">
                                {responsibility.status}
                              </span>
                            )}
                          </div>
                        </article>
                      )
                    })}
                  </div>
                </div>
              ),
            )}
          </div>)}
        </section>

        <div className="mt-8 border-t border-gray-100 pt-5 sm:hidden">
          {renderEventActions()}
          {renderParticipantMessageComposer()}
        </div>
        {(hasUnsavedChanges || canDeleteEvent || (eventCanChange && showAssignmentControls)) && (
          <footer className="mt-8 flex flex-wrap items-center justify-end gap-3 border-t border-gray-100 pt-5">
            {hasUnsavedChanges && (
              <button
                type="button"
                onClick={saveAssignments}
                disabled={Boolean(savingAssignmentId) || isDeletingEvent || Boolean(responsibilityForm)}
                className="min-h-11 flex-1 rounded-xl bg-[#896542] px-5 text-sm font-semibold text-white disabled:opacity-50 sm:flex-none"
              >
                {savingAssignmentId === "batch" ? "Saving…" : "Save Changes"}
              </button>
            )}
            {rosterButton}
            {canDeleteEvent && (
              <button
                type="button"
                onClick={deleteEvent}
                disabled={isDeletingEvent || Boolean(savingAssignmentId)}
                className="min-h-11 flex-1 rounded-xl bg-red-700 px-5 text-sm font-semibold text-white hover:bg-red-800 disabled:opacity-50 sm:flex-none"
              >
                {isDeletingEvent ? "Deleting…" : "Delete Event"}
              </button>
            )}
          </footer>
        )}
          </>
        )}
      </main>
      </div>
      {!roll && (showSignupView || hasAttendanceRoster) && renderAssignmentResponseFooter()}
    </div>,
    document.body,
  )
}

export default MinistryEventDetails
