import * as React from "react"
import { ministryFetch } from "../../utils/deviceSession"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import { MINISTRY_SESSION_KEY } from "./MinistryLogin"

const driveUrl = (file, mode = "view") =>
  `https://drive.google.com/file/d/${file.drive_id}/${mode}${file.resource_key ? "?resourcekey=" + file.resource_key : ""}`

export default function MinistryFiles({ ministryId }) {
  const [data, setData] = React.useState(null)
  const [draft, setDraft] = React.useState(null)
  const [file, setFile] = React.useState(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const reader = React.useRef(null)
  const run = React.useCallback(
    async (method, body) => {
      setBusy(true)
      setError("")
      try {
        const url = new URL(
          getFunctionEndpoint("ministry-files"),
          location.origin,
        )
        url.searchParams.set("ministryId", ministryId)
        const response = await ministryFetch(url, {
          method,
          body: JSON.stringify(body),
          headers: {
            "Content-Type": "application/json",
            Authorization:
              "Bearer " + sessionStorage.getItem(MINISTRY_SESSION_KEY),
          },
        })
        const result = await response.json()
        if (!response.ok) throw new Error(result.message)
        setData(result)
        setDraft(null)
      } catch (e) {
        setError(e.message || "Unable to load files.")
      } finally {
        setBusy(false)
      }
    },
    [ministryId],
  )
  React.useEffect(() => {
    run("GET")
  }, [run])
  const button =
    "rounded-lg bg-[#896542] px-4 py-2 font-semibold text-white disabled:opacity-50"
  return (
    <section className="space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="century-font text-3xl">Ministry files</h2>
        {data?.manage && !draft && (
          <button
            className={button}
            disabled={busy}
            onClick={() => setDraft({ title: "", link: "" })}
          >
            Add file
          </button>
        )}
      </div>
      {draft && (
        <form
          className="space-y-3 rounded-xl border p-4"
          onSubmit={(e) => {
            e.preventDefault()
            run(draft.id ? "PATCH" : "POST", draft)
          }}
        >
          <label className="block">
            Title
            <input
              required
              maxLength={150}
              className="mt-1 block w-full rounded-lg border p-3"
              value={draft.title}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            />
          </label>
          <label className="block">
            Google Drive file link
            <input
              required
              type="url"
              className="mt-1 block w-full rounded-lg border p-3"
              value={draft.link}
              onChange={(e) => setDraft({ ...draft, link: e.target.value })}
            />
          </label>
          <p className="text-sm text-gray-600">
            Only ministry members see this list. Manage access to the document
            in Google Drive.
          </p>
          <button className={button} disabled={busy}>
            Save file
          </button>
          <button
            type="button"
            className="ml-4"
            disabled={busy}
            onClick={() => {
              setDraft(null)
              setError("")
            }}
          >
            Cancel
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="text-red-700">
          {error}
        </p>
      )}
      {busy && <p role="status">Loading…</p>}
      {data?.files.length === 0 && !draft && <p>No files shared yet.</p>}
      {data?.files.map((item) => (
        <div
          key={item.id}
          className="flex flex-wrap items-center gap-4 border-b py-3"
        >
          <button
            className="min-w-0 flex-1 break-words text-left font-semibold text-[#704d30] underline"
            onClick={() => {
              setFile(item)
              reader.current.showModal()
            }}
          >
            {item.title}
          </button>
          {data.manage && !draft && (
            <>
              <button
                disabled={busy}
                onClick={() =>
                  setDraft({
                    id: item.id,
                    title: item.title,
                    link: driveUrl(item),
                  })
                }
              >
                Edit
              </button>
              <button
                disabled={busy}
                className="text-red-700"
                onClick={() => {
                  if (
                    confirm(
                      "Remove this link from the ministry? The file stays in Google Drive.",
                    )
                  )
                    run("DELETE", { id: item.id })
                }}
              >
                Remove
              </button>
            </>
          )}
        </div>
      ))}
      <dialog
        ref={reader}
        data-swipe-close=""
        onClose={() => setFile(null)}
        aria-label={file?.title}
        className="m-auto h-[94dvh] w-full max-w-5xl rounded-xl p-3"
      >
        {file && (
          <div className="flex h-full flex-col gap-3">
            <div className="flex justify-between">
              <a
                className="underline"
                href={driveUrl(file)}
                target="_blank"
                rel="noreferrer"
              >
                Open in Drive ↗
              </a>
              <button onClick={() => reader.current.close()}>Close</button>
            </div>
            <iframe
              className="w-full flex-1"
              title={file.title}
              src={driveUrl(file, "preview")}
            />
          </div>
        )}
      </dialog>
    </section>
  )
}
