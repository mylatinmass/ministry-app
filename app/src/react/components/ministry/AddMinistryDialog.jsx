import { ministryFetch as fetch } from "../../utils/deviceSession"
import * as React from "react"
import { XMarkIcon } from "@heroicons/react/24/outline"
import useAccessibleDialog from "../../hooks/useAccessibleDialog"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import { MINISTRY_SESSION_KEY } from "./MinistryLogin"

const AddMinistryDialog = ({ onClose, onCreated }) => {
  const titleId = React.useId()
  const [newMinistry, setNewMinistry] = React.useState({ name: "", description: "" })
  const [createError, setCreateError] = React.useState("")
  const [isCreating, setIsCreating] = React.useState(false)
  const closeDialog = () => {
    if (!isCreating) onClose()
  }
  const dialogRef = useAccessibleDialog(true, closeDialog)

  const createMinistry = async (event) => {
    event.preventDefault()
    if (isCreating || !newMinistry.name.trim()) return
    setCreateError("")
    setIsCreating(true)

    try {
      const token = window.sessionStorage.getItem(MINISTRY_SESSION_KEY)
      const response = await fetch(getFunctionEndpoint("ministry-create"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(newMinistry),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.message || "Unable to add ministry")
      }

      onCreated(result.ministry)
      onClose()
      window.dispatchEvent(new Event("ministry-events-updated"))
    } catch (error) {
      setCreateError(error.message)
    } finally {
      setIsCreating(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/45 p-4"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeDialog()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="ministry-dialog-surface w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl sm:p-8"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2
              id={titleId}
              className="century-font text-3xl text-[#896542]"
            >
              Add ministry
            </h2>
          </div>
          <button
            type="button"
            onClick={closeDialog}
            className="rounded-lg p-2 text-gray-400 transition hover:bg-gray-100 hover:text-gray-700"
            aria-label="Close add ministry dialog"
          >
            <XMarkIcon aria-hidden="true" className="size-6" />
          </button>
        </div>
        <form onSubmit={createMinistry} className="mt-6 space-y-5">
          <label className="block">
            <span className="text-sm font-semibold text-gray-700">
              Ministry name
            </span>
            <input
              required
              maxLength={120}
              value={newMinistry.name}
              onChange={(event) =>
                setNewMinistry((current) => ({
                  ...current,
                  name: event.target.value,
                }))
              }
              className="mt-2 h-12 w-full rounded-xl border border-gray-200 px-4 outline-none focus:border-[#C1A387] focus:ring-2 focus:ring-[#C1A387]/20"
            />
          </label>
          <label className="block">
            <span className="text-sm font-semibold text-gray-700">
              Description{" "}
              <span className="font-normal text-gray-400">(optional)</span>
            </span>
            <textarea
              rows={4}
              maxLength={500}
              value={newMinistry.description}
              onChange={(event) =>
                setNewMinistry((current) => ({
                  ...current,
                  description: event.target.value,
                }))
              }
              className="mt-2 w-full resize-none rounded-xl border border-gray-200 px-4 py-3 outline-none focus:border-[#C1A387] focus:ring-2 focus:ring-[#C1A387]/20"
            />
          </label>
          {createError && (
            <p role="alert" className="text-sm text-red-600">
              {createError}
            </p>
          )}
          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={closeDialog}
              className="rounded-xl border border-gray-200 px-5 py-3 font-semibold text-gray-600 hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isCreating || !newMinistry.name.trim()}
              className="rounded-xl bg-[#896542] px-5 py-3 font-semibold text-white transition hover:bg-[#6f4f34] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isCreating ? "Adding…" : "Add ministry"}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export default AddMinistryDialog
