import { getPool } from "./database"
import { json } from "./request"
import { getIdentityContext } from "./scheduling/authorization"

export function driveFile(link: unknown) {
  if (typeof link !== "string" || link.length > 2048 || !URL.canParse(link))
    return null
  const url = new URL(link)
  if (
    url.protocol !== "https:" ||
    !["drive.google.com", "docs.google.com"].includes(url.host)
  )
    return null
  const id =
    url.pathname.match(
      /^\/(?:file|document|spreadsheets|presentation|drawings)\/(?:u\/\d+\/)?d\/([\w-]+)(?:\/|$)/,
    )?.[1] ||
    (["/open", "/uc"].includes(url.pathname) && url.searchParams.get("id"))
  const key = url.searchParams.get("resourcekey")
  if (
    !id ||
    !/^[\w-]{10,200}$/.test(id) ||
    (key && !/^[\w-]{1,200}$/.test(key))
  )
    return null
  return { id, key: key || null }
}

export async function handleMinistryFiles(request: Request) {
  const client = await getPool().connect()
  try {
    const context = await getIdentityContext(client, request)
    const ministry = new URL(request.url).searchParams.get("ministryId")
    if (!ministry || !/^[a-f0-9-]{36}$/i.test(ministry))
      return json({ message: "Select a ministry." }, 400)
    const {
      rows: [member],
    } = await client.query(
      `
      SELECT mm.level FROM ministry_members mm JOIN ministries m ON m.id=mm.ministry_id
      WHERE mm.user_id=$1 AND mm.ministry_id=$2 AND mm.status='active' AND m.status='active'`,
      [context.user.id, ministry],
    )
    if (!member)
      return json(
        { message: "Files are available to active ministry members only." },
        403,
      )
    const manage =
      !context.isEmailLinkSession && ["owner", "admin"].includes(member.level)
    if (request.method !== "GET") {
      if (!manage)
        return json({ message: "Only ministry admins can manage files." }, 403)
      const body = await request.json().catch(() => null)
      if (
        !body ||
        (request.method !== "POST" && !/^[a-f0-9-]{36}$/i.test(body.id))
      )
        return json({ message: "Invalid file." }, 400)
      if (request.method === "DELETE") {
        const removed = await client.query(
          "DELETE FROM ministry_files WHERE ministry_id=$1 AND id=$2",
          [ministry, body.id],
        )
        if (!removed.rowCount) return json({ message: "File not found." }, 404)
      } else if (["POST", "PATCH"].includes(request.method)) {
        const file = driveFile(body.link)
        const title = typeof body.title === "string" && body.title.trim()
        if (!title || title.length > 150 || !file)
          return json(
            { message: "Enter a title and a Google Drive file link." },
            400,
          )
        const values = [ministry, title, file.id, file.key, context.user.id]
        const changed =
          request.method === "POST"
            ? await client.query(
                "INSERT INTO ministry_files (ministry_id,title,drive_id,resource_key,updated_by) VALUES ($1,$2,$3,$4,$5)",
                values,
              )
            : await client.query(
                "UPDATE ministry_files SET title=$2,drive_id=$3,resource_key=$4,updated_by=$5 WHERE ministry_id=$1 AND id=$6",
                [...values, body.id],
              )
        if (!changed.rowCount) return json({ message: "File not found." }, 404)
      } else return json({ message: "Method not allowed" }, 405)
    }
    const files = await client.query(
      "SELECT id,title,drive_id,resource_key FROM ministry_files WHERE ministry_id=$1 ORDER BY lower(title),id",
      [ministry],
    )
    return json({ manage, files: files.rows })
  } catch (err: any) {
    if (err.code === "23505")
      return json({ message: "This file is already listed." }, 409)
    if (err.code === "42P01" || err.code === "42501")
      return json({ message: "Ministry files need database setup." }, 503)
    return json({ message: "Cannot access ministry files." }, err.status || 500)
  } finally {
    client.release()
  }
}
