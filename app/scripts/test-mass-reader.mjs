import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import ts from "typescript"
import { runInNewContext } from "node:vm"
import { chooseMass } from "../src/server/scheduling/mass-match.mjs"
import { readTexts } from "../src/server/scheduling/mass-texts.mjs"
import ordo from "../src/server/scheduling/sspx-ordo.mjs"

const scheduled = (description, eventName) => ({
  schedule_source_key: "key",
  schedule_source_payload: { description, eventName },
})
test("individual Mass descriptions take precedence, with a default only for a known generic service", () => {
  const sunday = { id: 110, name: "XV Sunday after Pentecost" }
  const date = "2026-09-06"
  const day = ordo.toMinistryDay(
    {
      day: {
        date,
        celebration: sunday,
        solemnity: { id: 2124, name: "St. Pius X Pope and Confessor" },
        votives: [{ id: 5, name: "Sacred Heart" }],
      },
    },
    date,
  )
  const match = (...args) => chooseMass(scheduled(...args), day.massOptions)?.id
  assert.equal(match("Low Mass", sunday.name), "sspx-110")
  assert.equal(
    match("High Mass - External Solemnity of Saint Pius X", sunday.name),
    "sspx-2124",
  )
  assert.equal(match("Votive Mass of the Sacred Heart", sunday.name), "sspx-5")
  assert.equal(match("High Mass"), "sspx-110")
  assert.equal(match("Votive Mass", sunday.name), undefined)
  assert.equal(chooseMass({}, day.massOptions), null)
  assert.deepEqual(day.massOptions[1].rules, [])
})
test("Christmas services have distinct reading groups", () => {
  const date = "2026-12-25"
  const options = ordo.toMinistryDay(
    { day: { date, celebration: { id: 8, name: "Nativity" } } },
    date,
  ).massOptions
  for (const [name, group] of [
    ["Midnight Mass", "missa"],
    ["Mass at Dawn", "2missa"],
    ["Christmas Day Mass", "3missa"],
  ]) {
    assert.equal(chooseMass(scheduled(name), options).group, group)
  }
  assert.equal(chooseMass(scheduled("High Mass"), options), null)
})
test("preserve prohibitions and rubric references", () => {
  const date = "2026-12-28"
  const rule = {
    section: "missae",
    label: "Daily Mass for the dead",
    level: "vetitum",
    article: "423",
  }
  const result = ordo.toMinistryDay(
    {
      day: { date, celebration: { name: "Holy Innocents", id: 131 } },
      regulae: { directives: [rule] },
    },
    date,
  )
  assert.deepEqual(result.massOptions[0].rules, [{ ...rule, detail: "" }])
})
test("reading endpoint validates the selected celebration, date and language", async () => {
  const date = "2026-09-06"
  const fixture = async (url) => {
    assert.equal(new URL(url).searchParams.get("lang"), "es")
    return Response.json({
      day: { date },
      celebration: 2124,
      texts: { missa: { items: { oratio: "<h4>Oración</h4><p>Test</p>" } } },
    })
  }
  const data = await readTexts(date, "es", "sspx-2124", fixture)
  assert.equal(data.groups[0].sections[0].heading, "Oración")
  await assert.rejects(readTexts(date, "es", "sspx-110", fixture))
  await assert.rejects(readTexts(date, "de", "sspx-2124", fixture))
})

function loadServer(file, modules) {
  const source = readFileSync(
    new URL("../src/server/" + file, import.meta.url),
    "utf8",
  )
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  })
  const exports = {}
  runInNewContext(outputText, {
    exports,
    require: (id) => modules[id],
    URL,
    Response,
    console,
  })
  return exports
}
test("Drive links accept only Google file URLs and preserve the resource key", () => {
  const { driveFile } = loadServer("ministry-files.ts", {})
  assert.equal(
    driveFile("https://drive.google.com.example.org/file/d/1234567890/view"),
    null,
  )
  assert.equal(
    driveFile("https://drive.google.com/drive/folders/1234567890"),
    null,
  )
  assert.equal(
    driveFile(
      "https://docs.google.com/document/d/1234567890/edit?resourcekey=abc",
    ).key,
    "abc",
  )
})
test(
  "ministry files enforce actual membership and admin rights under the app role",
  { skip: !process.env.MINISTRY_TEST_SOCKET },
  async (t) => {
    const { Client } = (await import("pg")).default
    const client = new Client({
      host: process.env.MINISTRY_TEST_SOCKET,
      port: 55488,
      user: "ministry_test",
      database: "postgres",
    })
    await client.connect()
    t.after(() => client.end())
    await client.query("BEGIN")
    await client.query(`CREATE ROLE ministry_app;
    CREATE TABLE ministries(id uuid PRIMARY KEY,status text);
    CREATE TABLE ministry_accounts(id uuid PRIMARY KEY);
    CREATE TABLE ministry_members(user_id uuid,ministry_id uuid,level text,status text);
    GRANT SELECT ON ministries,ministry_members TO ministry_app;`)
    await client.query(
      readFileSync(
        new URL(
          "../migrations/20261228_01_ministry_files.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    )
    const ministry = crypto.randomUUID(),
      other = crypto.randomUUID(),
      id = crypto.randomUUID()
    await client.query("INSERT INTO ministry_accounts VALUES ($1)", [id])
    await client.query(
      "INSERT INTO ministries VALUES ($1,'active'),($2,'active')",
      [ministry, other],
    )
    await client.query(
      "INSERT INTO ministry_members VALUES ($1,$2,'admin','active'),($1,$3,'member','active')",
      [id, ministry, other],
    )
    await client.query("SET ROLE ministry_app")
    const user = { id, global_role: "super_admin" }
    const { handleMinistryFiles } = loadServer("ministry-files.ts", {
      "./database": {
        getPool: () => ({
          connect: () => ({ query: client.query.bind(client), release() {} }),
        }),
      },
      "./request": { json: (data, status = 200) => ({ data, status }) },
      "./scheduling/authorization": { getIdentityContext: () => ({ user }) },
    })
    const run = (method, body, mid = ministry) =>
      handleMinistryFiles(
        new Request("https://example.org/?ministryId=" + mid, {
          method,
          body: JSON.stringify(body),
        }),
      )
    const input = {
      title: "Booklet",
      link: "https://drive.google.com/file/d/abcdefghijk/view",
    }
    assert.equal((await run("POST", input, other)).status, 403)
    const created = await run("POST", input)
    assert.equal(created.status, 200)
    input.id = created.data.files[0].id
    assert.equal((await run("GET", undefined, other)).data.files.length, 0)
    assert.equal(
      (await run("PATCH", { ...input, title: "Changed" })).data.files[0].title,
      "Changed",
    )
    assert.equal((await run("DELETE", input)).data.files.length, 0)
    user.id = crypto.randomUUID()
    assert.equal((await run("GET")).status, 403)
    await client.query("ROLLBACK")
  },
)
