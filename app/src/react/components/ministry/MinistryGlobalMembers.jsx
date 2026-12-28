import RejectRequest from "./RejectRequest"
import useSwipeBack from "../../hooks/useSwipeBack"
import MemberSort, { sortMembers } from "./MemberSort"
import NewMemberBadge from "./NewMemberBadge"
import PrivateInviteLink from "./PrivateInviteLink"
import { ministryFetch as fetch } from "../../utils/deviceSession"
import * as React from "react"
import {
  ArrowLeftIcon,
  EnvelopeIcon,
  MagnifyingGlassIcon,
  ShieldCheckIcon,
  UserMinusIcon,
  UsersIcon,
} from "@heroicons/react/24/outline"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import { MINISTRY_SESSION_KEY } from "./MinistryLogin"
import { MinistryMcpApproval } from "./MinistryEventAi"
import MinistryPendingInvitations from "./MinistryPendingInvitations"
import MinistrySectionActions from "./MinistrySectionActions"

const globalRoleLabel = (role) => {
  if (role === "owner") return "Global Owner"
  if (role === "super_admin") return "Super Admin"
  return "Member"
}

const communicationChannelLabels = {
  email: "Email",
  telegram: "Telegram",
  push: "Push notifications",
  sms: "SMS",
}

const notificationCategoryLabels = {
  reminders: "Event reminders",
  scheduleChanges: "Schedule changes",
  announcements: "Announcements",
  volunteerOpportunities: "Volunteer opportunities",
}

const channelReadiness = (channel, settings) => {
  if (!settings?.connected) {
    return {
      ready: false,
      label: channel === "push" ? "No active device" : "Not connected",
      detail:
        channel === "email"
          ? "No email address is on file. Add one in Profile → Account."
          : channel === "telegram"
            ? "The member has not connected Telegram."
            : channel === "push"
              ? "The member has no active browser or device subscription."
              : "Ask the member to connect SMS in Profile → Notifications.",
    }
  }
  if (channel === "sms" && !settings.consented) {
    return {
      ready: false,
      label: "Consent required",
      detail: "A mobile number exists, but transactional SMS consent is missing.",
    }
  }
  if (!settings.enabled) {
    return {
      ready: false,
      label: channel === "email" ? "Email on file, turned off" : "Connected, turned off",
      detail: "The member has disabled notifications for this channel.",
    }
  }
  return {
    ready: true,
    label: "Ready to receive",
    detail: channel === "email" ? "An email address is on file and email notifications are enabled." : "Connected and enabled.",
  }
}

const MinistryGlobalMembers = ({ onOpenProfile }) => {
  const [data, setData] = React.useState(null)
  const [query, setQuery] = React.useState("")
  const [memberOrder, setMemberOrder] = React.useState("lastAsc")
  const [selectedMemberId, setSelectedMemberId] = React.useState(null)
  const [inviteOpen, setInviteOpen] = React.useState(false)
  const [memberView, setMemberView] = React.useState("all")
  const [privateInvite, setPrivateInvite] = React.useState(null)
  const [inviteEmail, setInviteEmail] = React.useState("")
  const [inviteMinistryIds, setInviteMinistryIds] = React.useState([])
  const [addMinistryId, setAddMinistryId] = React.useState("")
  const [message, setMessage] = React.useState("")
  const [errorMessage, setErrorMessage] = React.useState("")
  const [isLoading, setIsLoading] = React.useState(true)
  const [isSaving, setIsSaving] = React.useState(false)
  const [pendingMinistryIds, setPendingMinistryIds] = React.useState({})

  const authHeaders = React.useCallback(
    (json = false) => ({
      ...(json ? { "Content-Type": "application/json" } : {}),
      Authorization: `Bearer ${window.sessionStorage.getItem(MINISTRY_SESSION_KEY)}`,
    }),
    []
  )

  const loadMembers = React.useCallback(async () => {
    setIsLoading(true)
    setErrorMessage("")
    try {
      const response = await fetch(
        getFunctionEndpoint("ministry-global-members"),
        { headers: authHeaders() }
      )
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to load members")
      }
      setData(result)
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsLoading(false)
    }
  }, [authHeaders])

  React.useEffect(() => {
    loadMembers()
  }, [loadMembers])

  const selectedMember = React.useMemo(
    () => data?.members.find((member) => member.id === selectedMemberId) || null,
    [data, selectedMemberId]
  )

  const filteredMembers = React.useMemo(() => {
    if (!data) return []
    const normalized = query.trim().toLowerCase()
    const members = sortMembers(data.members, memberOrder)
    if (!normalized) return members
    return members.filter((member) =>
      [
        member.firstName,
        member.lastName,
        globalRoleLabel(member.globalRole),
        ...member.memberships.map((membership) => membership.ministryName),
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(normalized)
    )
  }, [data, query, memberOrder])

  const runMemberAction = async (change) => {
    setMessage("")
    setErrorMessage("")
    setIsSaving(true)
    try {
      const response = await fetch(getFunctionEndpoint("ministry-members"), {
        method: "PATCH",
        headers: authHeaders(true),
        body: JSON.stringify(change),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to update member")
      }
      setMessage(result.message)
      setAddMinistryId("")
      await loadMembers()
      window.dispatchEvent(new Event("ministry-events-updated"))
    } catch (error) {
      setErrorMessage(error.message)
    } finally {
      setIsSaving(false)
    }
  }

  const sendInvitationRequest = async ({ email, ministryIds, delivery, minorApproved }) => {
    setPrivateInvite(null)
    setMessage("")
    setErrorMessage("")
    setIsSaving(true)
    try {
      const response = await fetch(getFunctionEndpoint("ministry-members"), {
        method: "POST",
        headers: authHeaders(true),
        body: JSON.stringify({
          email,
          ministryIds,
          delivery,
          minorApproved,
        }),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to send invitation")
      }
      if (result.invitationUrl) setPrivateInvite({ email, url: result.invitationUrl, expiresAt: result.expiresAt })
      setMessage(result.message)
      await loadMembers()
      return true
    } catch (error) {
      setErrorMessage(error.message)
      return false
    } finally {
      setIsSaving(false)
    }
  }

  const sendInvitation = async (event) => {
    event.preventDefault()
    const sent = await sendInvitationRequest({
      email: inviteEmail,
      minorApproved: event.currentTarget.elements.minorApproved.checked,
      delivery: event.nativeEvent.submitter?.value === "link" ? "link" : "email",
      ministryIds: inviteMinistryIds,
    })
    if (sent) {
      setInviteEmail("")
      setInviteMinistryIds([])
      setInviteOpen(false)
    }
  }

  const addExistingMember = async () => {
    if (!selectedMember?.id || !addMinistryId) return
    await runMemberAction({
      action: "add_existing_member",
      userId: selectedMember.id,
      ministryId: addMinistryId,
    })
  }

  useSwipeBack(selectedMember || inviteOpen || memberView !== "all", "detail", () => {
    if (isSaving) return
    if (selectedMember) {
      setSelectedMemberId(null)
      setMessage("")
      setErrorMessage("")
    } else if (inviteOpen) setInviteOpen(false)
    else setMemberView("all")
  })

  if (isLoading && !data) {
    return <p className="p-8 text-center text-gray-500">Loading members...</p>
  }

  if (!data) {
    return (
      <p role="alert" className="p-8 text-center text-red-700">
        {errorMessage}
      </p>
    )
  }

  const notice = (message || errorMessage) && (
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
  )
  const memberActions = [
    {
      id: "all",
      label: "All Members",
      icon: UsersIcon,
      active: memberView === "all" && !selectedMember,
      onClick: () => {
        setSelectedMemberId(null)
        setMemberView("all")
      },
    },
    {
      id: "pending",
      label: "Pending Members",
      icon: ShieldCheckIcon,
      hidden: !data.canManage,
      active: memberView === "pending" && !selectedMember,
      onClick: () => {
        setSelectedMemberId(null)
        setMemberView("pending")
      },
    },
    {
      id: "add",
      label: "Add New Member",
      icon: EnvelopeIcon,
      hidden: !data.canInvite,
      active: inviteOpen && !selectedMember,
      onClick: () => {
        setSelectedMemberId(null)
        setMemberView("all")
        setInviteOpen((current) => {
          const nextOpen = !current
          if (nextOpen && data.invitableMinistries.length === 1) {
            setInviteMinistryIds([data.invitableMinistries[0].id])
          }
          return nextOpen
        })
      },
    },
  ]

  if (selectedMember) {
    const existingMinistryIds = new Set(
      selectedMember.memberships.map((membership) => membership.ministryId)
    )
    const availableMinistries = data.invitableMinistries.filter(
      (ministry) => !existingMinistryIds.has(ministry.id)
    )
    const isCurrentUser = selectedMember.id === data.currentUserId

    return (
      <div className="space-y-5">
        {data.canManage && <MinistrySectionActions label="Member actions" actions={memberActions} />}
        {notice}
        <button
          type="button"
          onClick={() => {
            setSelectedMemberId(null)
            setMessage("")
            setErrorMessage("")
          }}
          className="inline-flex items-center gap-2 text-sm font-semibold text-[#6f4f34]"
        >
          <ArrowLeftIcon className="size-4" />
          Back to members
        </button>

        <header className="rounded-2xl border border-gray-100 bg-white p-6 shadow-sm">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div>
              <h2 className="century-font text-3xl text-gray-950">
                {selectedMember.firstName} {selectedMember.lastName}
                {selectedMember.backgroundCheckVerified && (
                  <ShieldCheckIcon
                    className="ml-2 inline size-7 text-orange-500"
                    aria-label="Background check verified"
                  />
                )}
              </h2>
            </div>
            <span className="self-start rounded-full bg-[#f4ede6] px-3 py-1 text-xs font-semibold text-[#896542]">
              {globalRoleLabel(selectedMember.globalRole)}
            </span>
          </div>
        </header>

        {data.canManageAll && selectedMember.communications && (
          <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
            <div>
              <h3 className="font-semibold text-gray-900">
                Communications and notifications
              </h3>
              <p className="mt-1 text-sm text-gray-500">
                {Object.entries(selectedMember.communications.channels).filter(([key, value]) => channelReadiness(key, value).ready).length} active methods · At least two needed. Members must connect their own devices and grant consent.
              </p>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {Object.entries(selectedMember.communications.channels).map(
                ([channel, settings]) => {
                  const readiness = channelReadiness(channel, settings)
                  return (
                    <article
                      key={channel}
                      className={`rounded-xl border p-4 ${
                        readiness.ready
                          ? "border-green-200 bg-green-50/60"
                          : "border-amber-200 bg-amber-50/60"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="font-semibold text-gray-900">
                          {communicationChannelLabels[channel]}
                        </h4>
                        <span
                          className={`size-2.5 rounded-full ${
                            readiness.ready ? "bg-green-500" : "bg-amber-500"
                          }`}
                          aria-hidden="true"
                        />
                      </div>
                      <p
                        className={`mt-2 text-sm font-semibold ${
                          readiness.ready ? "text-green-800" : "text-amber-800"
                        }`}
                      >
                        {readiness.label}
                      </p>
                      <p className="mt-1 text-xs leading-5 text-gray-600">
                        {readiness.detail}
                      </p>
                      {settings.connected && !settings.enabled && (channel !== "sms" || settings.consented) && (
                        <button type="button" disabled={isSaving}
                          className="mt-3 rounded-lg bg-[#896542] px-3 py-2 text-sm font-semibold text-white disabled:opacity-50"
                          onClick={() => runMemberAction({ action: "activate_channel", userId: selectedMember.id, channel })}>
                          Activate {communicationChannelLabels[channel]}
                        </button>
                      )}
                    </article>
                  )
                }
              )}
            </div>

            <div className="mt-5 border-t border-gray-100 pt-4">
              <h4 className="text-sm font-semibold text-gray-900">
                Notification categories
              </h4>
              <p className="mt-1 text-xs text-gray-500">
                A ready channel will still skip a notification when its category is turned off.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {Object.entries(selectedMember.communications.categories).map(
                  ([category, enabled]) => (
                    <span
                      key={category}
                      className={`rounded-full px-3 py-1.5 text-xs font-semibold ${
                        enabled
                          ? "bg-green-100 text-green-800"
                          : "bg-gray-100 text-gray-600"
                      }`}
                    >
                      {notificationCategoryLabels[category]} · {enabled ? "On" : "Off"}
                    </span>
                  )
                )}
              </div>
            </div>
          </section>
        )}

        {data.canManageBackgroundChecks && (
          <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex items-start gap-3">
                <ShieldCheckIcon className={`mt-0.5 size-6 ${selectedMember.backgroundCheckVerified ? "text-orange-500" : "text-gray-400"}`} />
                <div>
                  <h3 className="font-semibold text-gray-900">Background check</h3>
                  <p className="mt-1 text-sm text-gray-500">
                    Only the verification result is stored. Reports and private reasons remain outside the app.
                  </p>
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={selectedMember.backgroundCheckVerified}
                disabled={isSaving}
                onClick={() =>
                  runMemberAction({
                    action: "set_background_check_verified",
                    userId: selectedMember.id,
                    verified: !selectedMember.backgroundCheckVerified,
                  })
                }
                className={`relative inline-flex h-8 w-14 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${selectedMember.backgroundCheckVerified ? "bg-orange-500" : "bg-gray-300"}`}
              >
                <span className={`inline-block size-6 rounded-full bg-white shadow transition-transform ${selectedMember.backgroundCheckVerified ? "translate-x-7" : "translate-x-1"}`} />
                <span className="sr-only">
                  {selectedMember.backgroundCheckVerified ? "Remove verification" : "Mark verified"}
                </span>
              </button>
            </div>
            <p className="mt-3 text-xs font-semibold text-gray-500">
              {selectedMember.backgroundCheckVerified
                ? `Verified${selectedMember.backgroundCheckVerifiedAt ? ` · ${new Date(selectedMember.backgroundCheckVerifiedAt).toLocaleDateString()}` : ""}`
                : "Not verified"}
            </p>
          </section>
        )}

        {data.canManageAll && <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
          <div className="flex items-center gap-3">
            <ShieldCheckIcon className="size-6 text-[#896542]" />
            <div>
              <h3 className="font-semibold text-gray-900">Account access</h3>
              <p className="text-sm text-gray-500">
                Super Admins can see and manage every Ministry app ministry.
              </p>
            </div>
          </div>
          {selectedMember.globalRole === "owner" || isCurrentUser ? (
            <p className="mt-4 rounded-xl bg-gray-50 px-4 py-3 text-sm font-semibold text-gray-700">
              {selectedMember.globalRole === "owner"
                ? "Global Owner access cannot be changed here."
                : "You cannot change your own Super Admin access."}
            </p>
          ) : (
            <label className="mt-4 block max-w-sm text-sm font-semibold text-gray-700">
              Global access level
              <select
                value={selectedMember.globalRole}
                disabled={isSaving}
                onChange={(event) => {
                  const nextRole = event.target.value
                  const description =
                    nextRole === "super_admin"
                      ? `Grant ${selectedMember.firstName} Super Admin access to every ministry?`
                      : `Remove ${selectedMember.firstName}'s Super Admin access?`
                  if (window.confirm(description)) {
                    runMemberAction({
                      action: "set_global_role",
                      userId: selectedMember.id,
                      globalRole: nextRole,
                    })
                  }
                }}
                className="mt-2 h-11 w-full rounded-lg border border-gray-200 bg-white px-3 font-normal"
              >
                <option value="regular">Regular Ministry account</option>
                <option value="super_admin">Super Admin</option>
              </select>
            </label>
          )}
          <MinistryMcpApproval key={selectedMember.id} userId={selectedMember.id} />
        </section>}

        {data.canManageAll && selectedMember.globalRole !== "owner" && !isCurrentUser && (
          <section className="rounded-2xl border border-red-100 bg-white p-5 shadow-sm">
            <h3 className="font-semibold text-gray-900">Suppress member profile</h3>
            <p className="mt-1 max-w-3xl text-sm text-gray-500">
              This removes the member from every active Ministry list and blocks Ministry sign-in.
              Their account, assignments, membership history, and audit history are retained so the
              same profile can be restored if they accept a future invitation.
            </p>
            <button
              type="button"
              disabled={isSaving}
              onClick={() =>
                window.confirm(
                  `Suppress ${selectedMember.firstName} ${selectedMember.lastName}? They will be removed from every active Ministry list but their history will be retained.`
                ) &&
                runMemberAction({
                  userId: selectedMember.id,
                  action: "suppress_profile",
                })
              }
              className="mt-4 inline-flex items-center justify-center gap-2 rounded-lg border border-red-200 px-4 py-2 text-sm font-semibold text-red-700 disabled:opacity-50"
            >
              <UserMinusIcon className="size-4" />
              Suppress member profile
            </button>
          </section>
        )}

        <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
          <h3 className="font-semibold text-gray-900">Ministry memberships</h3>
          <div className="mt-4 space-y-3">
            {selectedMember.memberships.map((membership) => {
              const ministryLevels = data.levels.filter(
                (level) => level.ministryId === membership.ministryId
              )
              return (
                <div
                  key={membership.id}
                  className="grid gap-3 rounded-xl border border-gray-100 p-4 lg:grid-cols-[1fr_auto_auto_auto] lg:items-end"
                >
                  <div>
                    <p className="font-semibold text-gray-900">{membership.ministryName}</p>
                    {data.canManage && <NewMemberBadge membership={membership} showDate />}
                    <p className="mt-1 text-xs text-gray-500">
                      {membership.highestLevelName || "No ministry level assigned"}
                    </p>
                  </div>
                  <label className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                    Ministry access
                    {membership.role === "owner" ? (
                      <span className="mt-1 block rounded-lg bg-[#f4ede6] px-3 py-2 text-sm normal-case text-[#896542]">
                        Owner
                      </span>
                    ) : (
                      <select
                        value={membership.role}
                        disabled={isSaving}
                        onChange={(event) =>
                          runMemberAction({
                            ministryId: membership.ministryId,
                            userId: selectedMember.id,
                            action: "set_role",
                            level: event.target.value,
                          })
                        }
                        className="mt-1 block rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-semibold normal-case tracking-normal text-gray-700"
                      >
                        <option value="member">Member</option>
                        <option value="admin">Ministry Admin</option>
                      </select>
                    )}
                  </label>
                  <label className="text-xs font-semibold uppercase tracking-wide text-gray-400">
                    Highest level
                    <select
                      value={membership.highestLevelId || ""}
                      disabled={isSaving}
                      onChange={(event) =>
                        runMemberAction({
                          ministryId: membership.ministryId,
                          userId: selectedMember.id,
                          action: "set_ministry_level",
                          highestLevelId: event.target.value,
                        })
                      }
                      className="mt-1 block min-w-48 rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm font-semibold normal-case tracking-normal text-gray-700"
                    >
                      <option value="">Not assigned</option>
                      {ministryLevels.map((level) => (
                        <option key={level.id} value={level.id}>
                          Level {level.rankOrder} · {level.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  {membership.role !== "owner" && (
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={() =>
                        window.confirm(
                          `Remove ${selectedMember.firstName} from ${membership.ministryName}?`
                        ) &&
                        runMemberAction({
                          ministryId: membership.ministryId,
                          userId: selectedMember.id,
                          action: "remove",
                        })
                      }
                      className="inline-flex items-center justify-center gap-1 rounded-lg border border-red-200 px-3 py-2 text-xs font-semibold text-red-700 disabled:opacity-50"
                    >
                      <UserMinusIcon className="size-4" />
                      Remove from ministry
                    </button>
                  )}
                </div>
              )
            })}
          </div>

          {selectedMember.eligibleForDirectAdd && availableMinistries.length > 0 && (
            <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-center">
              <select
                value={addMinistryId}
                onChange={(event) => setAddMinistryId(event.target.value)}
                className="h-10 rounded-lg border border-gray-200 bg-white px-3 text-sm"
              >
                <option value="">Add to a ministry…</option>
                {availableMinistries.map((ministry) => (
                  <option key={ministry.id} value={ministry.id}>
                    {ministry.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={isSaving || !addMinistryId}
                onClick={addExistingMember}
                className="inline-flex items-center justify-center gap-2 rounded-lg border border-[#d8c7b8] px-3 py-2 text-sm font-semibold text-[#6f4f34] disabled:opacity-50"
              >
                Add to ministry
              </button>
            </div>
          )}
        </section>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {data.canManage && (
        <MinistrySectionActions
          label="Member actions"
          actions={memberActions}
        />
      )}
      {notice}
      {memberView === "all" && (
      <section className="bg-white">
        {privateInvite && <PrivateInviteLink privateInvite={privateInvite} onDismiss={() => setPrivateInvite(null)} />}
        {inviteOpen && (
          <form onSubmit={sendInvitation} className="mb-4 space-y-3 bg-white">
            <h3 className="font-semibold text-gray-900">Send a private Ministry invitation</h3>
            <input
              type="email"
              required
              value={inviteEmail}
              onChange={(event) => setInviteEmail(event.target.value)}
              placeholder="member@example.com"
              className="h-11 w-full max-w-lg rounded-lg border border-gray-200 bg-white px-3 text-sm"
            />
            <label className="flex items-start gap-2 text-sm text-gray-700">
              <input type="checkbox" name="minorApproved" key={inviteEmail} className="size-4 accent-orange-500" />
              I approve this person under 18 for an independent account.
            </label>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {data.invitableMinistries.map((ministry) => (
                <label key={ministry.id} className="flex items-center gap-2 text-sm text-gray-700">
                  <input
                    type="checkbox"
                    checked={inviteMinistryIds.includes(ministry.id)}
                    onChange={() =>
                      setInviteMinistryIds((current) =>
                        current.includes(ministry.id)
                          ? current.filter((id) => id !== ministry.id)
                          : [...current, ministry.id]
                      )
                    }
                    className="size-4 accent-[#896542]"
                  />
                  {ministry.name}
                </label>
              ))}
            </div>
            <button
              type="submit"
              disabled={isSaving || !inviteMinistryIds.length}
              className="inline-flex items-center gap-2 rounded-lg bg-[#896542] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
            >
              <EnvelopeIcon className="size-4" />
              Email invitation
            </button>
            <button type="submit" value="link" disabled={isSaving || !inviteMinistryIds.length}
              className="ml-2 rounded-lg border border-[#896542] px-4 py-2 text-sm font-semibold text-[#6f4f34] disabled:opacity-50">
              Create private invite link
            </button>
          </form>
        )}

        <div className="flex items-center gap-1 sm:gap-3">
          <label className="relative min-w-0 flex-1">
            <span className="sr-only">Search members</span>
            <MagnifyingGlassIcon className="pointer-events-none absolute left-3 top-3.5 hidden size-5 text-gray-400 sm:block" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search"
              className="h-12 w-full rounded-xl border border-gray-200 px-2 sm:pl-10 sm:pr-3 text-sm outline-none focus:border-[#896542]"
            />
          </label>
          <MemberSort value={memberOrder} onChange={setMemberOrder} />
        </div>
      </section>
      )}

      {memberView === "pending" && (
      <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <div className="mb-4">
          <h2 className="century-font text-2xl text-gray-950">
            Pending member approvals
          </h2>
          <p className="mt-1 text-sm text-gray-500">
            New members awaiting acceptance into the Ministry app.
          </p>
        </div>
        <div className="space-y-3">
          {(data.pendingMembers || []).map((member) => {
            const selectedIds = pendingMinistryIds[member.id] || []
            return (
              <article key={member.id} className="rounded-xl border border-amber-100 bg-amber-50/40 p-4">
                <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                  <div>
                    <p className="font-semibold text-gray-900">{member.firstName} {member.lastName}</p>
                    <p className="mt-1 text-sm text-gray-600">Child of {member.guardianName}</p>
                    <p className="text-xs text-gray-500">Parent {member.guardianName} asked to add this child.</p>
                  </div>
                  <div className="flex gap-2">
                    <button type="button" disabled={isSaving} onClick={() => runMemberAction({ action: "approve_app_member", userId: member.id, ministryIds: selectedIds })} className="rounded-lg bg-[#896542] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">Accept</button>
                    <RejectRequest name={`${member.firstName} ${member.lastName}`} guardian pendingProfile disabled={isSaving} onReject={reason => runMemberAction({ action: "decline_app_member", userId: member.id, reason })} />
                  </div>
                </div>
                <fieldset className="mt-4">
                  <legend className="text-xs font-semibold uppercase tracking-wide text-gray-500">Assign ministries when accepted (optional)</legend>
                  <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {data.ministries.map((ministry) => (
                      <label key={ministry.id} className="flex items-center gap-2 text-sm text-gray-700">
                        <input type="checkbox" checked={selectedIds.includes(ministry.id)} onChange={() => setPendingMinistryIds((current) => ({ ...current, [member.id]: selectedIds.includes(ministry.id) ? selectedIds.filter((id) => id !== ministry.id) : [...selectedIds, ministry.id] }))} className="size-4 accent-[#896542]" />
                        {ministry.name}
                      </label>
                    ))}
                  </div>
                </fieldset>
              </article>
            )
          })}
          {!(data.pendingMembers || []).length && (
            <p className="rounded-xl border border-dashed border-gray-200 p-6 text-center text-gray-500">No members pending approval.</p>
          )}
        </div>
      </section>
      )}

      {memberView === "pending" && (
      <section className="rounded-2xl border border-gray-100 bg-white p-5 shadow-sm">
        <div className="mb-4">
          <h2 className="century-font text-2xl text-gray-950">
            Invitations awaiting a response
          </h2>
          <p className="mt-1 text-sm text-gray-500">
            Already approved. Each recipient needs to accept or create an account.
          </p>
        </div>
        <MinistryPendingInvitations
          invitations={data.invitations || []}
          onAction={(action, invitation) =>
            runMemberAction({ action, invitationId: invitation.id })
          }
          disabled={isSaving}
        />
      </section>
      )}

      {memberView === "all" && (
      <section className="bg-white">
        <div className="divide-y divide-gray-100">
          {filteredMembers.map((member) => {
            const isSelf = member.id === data.currentUserId
            const manage = () => {
              setSelectedMemberId(member.id)
              setMessage("")
              setErrorMessage("")
            }
            return (
              <div key={member.id} className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={!isSelf && !data.canManage}
                  onClick={isSelf ? onOpenProfile : manage}
                  className={`min-w-0 flex-1 px-1 py-3 text-left font-semibold enabled:hover:bg-[#faf8f5] disabled:cursor-default ${isSelf ? "text-orange-700 hover:underline" : "text-gray-900"}`}
                >
                  {member.firstName} {member.lastName}{" "}
                  {data.canManage && <NewMemberBadge membership={member} />}
                </button>
                {isSelf && data.canManage && (
                  <button type="button" onClick={manage} className="px-2 py-3 text-sm font-semibold text-[#6f4f34] hover:underline">
                    Manage
                  </button>
                )}
              </div>
            )
          })}
          {!filteredMembers.length && (
            <p className="p-8 text-center text-gray-500">No members match this search.</p>
          )}
        </div>
      </section>
      )}
    </div>
  )
}

export default MinistryGlobalMembers
