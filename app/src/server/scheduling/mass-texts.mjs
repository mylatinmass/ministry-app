import ordo from "./sspx-ordo.mjs"

export async function readTexts(date, lang, option, fetchImpl = fetch) {
  const match = /^sspx-(\d+)(?:-[23])?$/.exec(option || "")
  if (
    !/^\d{4}-\d\d-\d\d$/.test(date) ||
    !["en", "es", "la"].includes(lang) ||
    (option && !match)
  ) {
    throw new Error("Invalid reading selection")
  }
  const query = new URLSearchParams({
    lang,
    source: "civitates-foederatae",
    congregation: "fsspx",
    mode: "civil",
  })
  if (match) query.set("celebration", match[1])
  const response = await fetchImpl(
    `https://ordo.fsspx.org/api/v1/calendar/${date.replaceAll("-", "/")}/texts?${query}`,
    {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(9000),
    },
  )
  if (!response.ok) throw new Error("Ordo texts unavailable")
  const result = await response.json()
  if (
    result.day?.date !== date ||
    (match && String(result.celebration) !== match[1])
  )
    throw new Error("Different Mass")
  const groups = Object.entries(result.texts || {})
    .filter(([key]) => /^\d*missa$/.test(key))
    .map(([key, group]) => ({
      key,
      title: ordo.plainText(group.html),
      sections: Object.entries(group.items || {}).flatMap(([id, html]) => {
        if (typeof html !== "string" || !/^[a-z0-9_-]+$/i.test(id)) return []
        const heading = html.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i)
        const paragraphs = html
          .replace(heading?.[0] || "", "")
          .split(/<\/p>|<br\s*\/?>/i)
          .map(ordo.plainText)
          .filter(Boolean)
        return paragraphs.length
          ? [{ id, heading: ordo.plainText(heading?.[1]), paragraphs }]
          : []
      }),
    }))
    .filter((group) => group.sections.length)
  if (!groups.length) throw new Error("Missing texts")
  return { groups, incomplete: Boolean(result.missing?.length) }
}
