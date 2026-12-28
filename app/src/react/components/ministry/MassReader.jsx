import * as React from "react"
import {
  MusicalNoteIcon,
  BookOpenIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline"
import { ministryFetch } from "../../utils/deviceSession"
import getFunctionEndpoint from "../../utils/getFunctionEndpoint"
import { MINISTRY_SESSION_KEY } from "./MinistryLogin"

const languages = { en: "English", la: "Latin", es: "Español" }
const chantParts =
  /^\d*(introit|graduale|alleluia|tractus|sequentia|offertorium|communio)$/
const closeClass = "rounded-lg border p-2 text-sm font-semibold"

export function MassReader({ reference, option }) {
  const { day, profileId, canSeeChants, event } = reference
  const key = "ministry-reader-language-" + profileId
  const [lang, setLang] = React.useState(() => {
    try {
      const saved = localStorage.getItem(key)
      if (Object.hasOwn(languages, saved)) return saved
    } catch {}
    return "en"
  })
  const [open, setOpen] = React.useState(false)
  const [data, setData] = React.useState(null)
  const [score, setScore] = React.useState("")
  const dialog = React.useRef(null)
  const music = React.useRef(null)
  const date = day.liturgicalDate
  const optionId = option?.id?.startsWith("sspx-") ? option.id : ""
  const query = new URLSearchParams({ source: "civitates-foederatae" })
  if (optionId) query.set("celebration", optionId.split("-")[1])
  const external = `https://ordo.fsspx.org/${lang}/day/${date}?${query}`
  React.useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const params = new URLSearchParams({
      reader: "1",
      date,
      lang,
      option: optionId,
    })
    ministryFetch(getFunctionEndpoint("scheduling/ordo") + "?" + params, {
      signal: controller.signal,
      headers: {
        Authorization: "Bearer " + sessionStorage.getItem(MINISTRY_SESSION_KEY),
      },
    })
      .then(async (response) => {
        if (!response.ok) throw new Error()
        const result = await response.json()
        if (!controller.signal.aborted) setData(result)
      })
      .catch(() => {
        if (!controller.signal.aborted) setData({ fallback: true })
      })
    return () => controller.abort()
  }, [open, date, lang, optionId])

  const rules = option?.rules || []
  const groups = data?.groups?.filter(
    (group) =>
      (!event && !reference.currentMass) ||
      !option?.group ||
      group.key === option.group,
  )
  const title = option?.label || day.celebration
  const scoreUrl = external + "&scores=1#t-" + encodeURIComponent(score)
  return (
    <div className="my-3 space-y-3 text-left">
      {reference.needsReview && (
        <p
          role="alert"
          className="rounded-xl bg-orange-50 p-3 text-sm font-semibold text-orange-900"
        >
          No Davie calendar match. Review this Mass in Ordo details.
        </p>
      )}
      <button
        type="button"
        className="inline-flex items-center gap-2 rounded-lg bg-[#795535] px-4 py-2.5 font-semibold text-white"
        onClick={() => {
          setOpen(true)
          dialog.current.showModal()
        }}
      >
        <BookOpenIcon className="size-5" />
        Mass readings
      </button>
      <details className="rounded-xl border border-[#e6dace] bg-[#fcf9f5] p-3 text-sm text-[#65442c]">
        <summary className="cursor-pointer font-semibold">
          Rules of the Day{" "}
          {rules.length > 0 && (
            <span className="ml-1 font-normal">({rules.length})</span>
          )}
        </summary>
        {!rules.length && (
          <a
            className="mt-3 block underline"
            target="_blank"
            rel="noreferrer"
            href={external}
          >
            View celebration in the Ordo ↗
          </a>
        )}
        {["missa", "missae"].map((section) => {
          const items = rules.filter((rule) => rule.section === section)
          return items.length ? (
            <div key={section} className="mt-4">
              <h4 className="text-xs font-bold uppercase tracking-wider">
                {section === "missa" ? "Mass" : "Masses allowed"}
              </h4>
              <ul className="divide-y divide-[#eee5db]">
                {items.map((rule, i) => (
                  <li key={i} className="py-2">
                    <span
                      className={
                        rule.level === "vetitum"
                          ? "font-semibold text-red-800"
                          : ""
                      }
                    >
                      {rule.level === "vetitum"
                        ? "Not permitted · "
                        : rule.level === "permissum"
                          ? "Allowed · "
                          : rule.level === "praescriptum"
                            ? "✓ "
                            : ""}
                      {rule.label}
                    </span>
                    {rule.article && (
                      <small className="ml-1">n. {rule.article}</small>
                    )}
                    {rule.detail && <p className="mt-1">{rule.detail}</p>}
                  </li>
                ))}
              </ul>
            </div>
          ) : null
        })}
      </details>
      <dialog
        ref={dialog}
        data-swipe-close=""
        aria-label="Mass readings"
        onClose={() => {
          setOpen(false)
          setData(null)
        }}
        className="m-auto h-[100dvh] max-h-none w-full max-w-3xl bg-[#fffcf7] p-0 text-[#35271e] backdrop:bg-black/50"
      >
        {open && (
          <div className="flex h-full flex-col">
            <header className="flex items-center justify-between gap-2 border-b px-4 pb-3 pt-[max(12px,env(safe-area-inset-top))]">
              <select
                aria-label="Reading language"
                className="rounded-lg border bg-white p-2 text-base"
                value={lang}
                onChange={(e) => {
                  setData(null)
                  setLang(e.target.value)
                  try {
                    localStorage.setItem(key, e.target.value)
                  } catch {}
                }}
              >
                {Object.entries(languages).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
              <a
                href={external}
                target="_blank"
                rel="noreferrer"
                className="text-sm underline"
              >
                Ordo ↗
              </a>
              <button
                type="button"
                className={closeClass}
                onClick={() => dialog.current.close()}
                aria-label="Close readings"
              >
                <XMarkIcon className="size-5" />
              </button>
            </header>
            <article className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-6 pb-[max(40px,env(safe-area-inset-bottom))] sm:px-10">
              <h2 className="century-font text-3xl">{title}</h2>
              {!data ? (
                <p role="status" className="mt-6">
                  Loading readings…
                </p>
              ) : !groups?.length ? (
                <iframe
                  title="FSSPX Ordo"
                  className="mt-4 h-full w-full"
                  src={external}
                />
              ) : (
                groups.map((group) => (
                  <div lang={lang} key={group.key}>
                    {groups.length > 1 && (
                      <h3 className="mt-6 text-xl font-bold">{group.title}</h3>
                    )}
                    {group.sections.map((item) => (
                      <section key={item.id} className="mt-6">
                        <div className="flex items-center justify-between gap-3">
                          <h4 className="font-semibold text-[#9e372c]">
                            {item.heading}
                          </h4>
                          {canSeeChants && chantParts.test(item.id) && (
                            <button
                              type="button"
                              aria-label={"View chant for " + item.heading}
                              onClick={() => {
                                setScore(item.id)
                                music.current.showModal()
                              }}
                              className="rounded-full border border-[#d7c6ae] p-2.5 text-[#795535]"
                            >
                              <MusicalNoteIcon className="size-5" />
                            </button>
                          )}
                        </div>
                        {item.paragraphs.map((text, i) => (
                          <p
                            key={i}
                            className="mt-2 font-serif text-xl leading-relaxed"
                          >
                            {text}
                          </p>
                        ))}
                      </section>
                    ))}
                  </div>
                ))
              )}
              {data?.incomplete && (
                <a
                  href={external}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-5 block underline"
                >
                  View missing passages in the Ordo ↗
                </a>
              )}
            </article>
          </div>
        )}
      </dialog>
      <dialog
        ref={music}
        data-swipe-close=""
        aria-label="Chant score"
        onClose={() => setScore("")}
        className="m-0 h-[100dvh] max-h-none w-screen max-w-none p-0"
      >
        {score && (
          <div className="flex h-full flex-col">
            <header className="flex items-center justify-between px-4 pb-2 pt-[max(12px,env(safe-area-inset-top))]">
              <a
                href={scoreUrl}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                Open score in Ordo ↗
              </a>
              <button
                type="button"
                className={closeClass}
                onClick={() => music.current.close()}
              >
                Back to readings
              </button>
            </header>
            <iframe
              title="Gregorian chant"
              className="w-full flex-1"
              src={scoreUrl}
            />
          </div>
        )}
      </dialog>
    </div>
  )
}

export function MassReviewAlerts({ onSelect }) {
  const [events, setEvents] = React.useState([])
  React.useEffect(() => {
    let current
    function refresh() {
      current?.abort()
      const controller = new AbortController()
      current = controller
      ministryFetch(getFunctionEndpoint("scheduling/ordo") + "?review=1", {
        signal: controller.signal,
        headers: {
          Authorization:
            "Bearer " + sessionStorage.getItem(MINISTRY_SESSION_KEY),
        },
      })
        .then((response) => response.json())
        .then((data) => {
          if (!controller.signal.aborted) setEvents(data.events || [])
        })
        .catch(() => {})
    }
    refresh()
    window.addEventListener("mass-review-changed", refresh)
    return () => {
      current?.abort()
      window.removeEventListener("mass-review-changed", refresh)
    }
  }, [])
  if (!events.length) return null
  return (
    <aside
      role="status"
      className="mb-4 rounded-xl bg-orange-50 p-4 text-orange-900"
    >
      <h3 className="font-semibold">No Davie calendar match · Next 7 days</h3>
      {events.map((event) => (
        <button
          type="button"
          key={event.id}
          onClick={() => onSelect(event)}
          className="block py-2 text-left underline"
        >
          {new Date(event.start_time).toLocaleString("en-US", {
            timeZone: "America/New_York",
            weekday: "short",
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          })}{" "}
          · {event.title}
        </button>
      ))}
    </aside>
  )
}
