import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import ts from "typescript"

const source = readFileSync(
  new URL("../src/server/scheduling/templates.ts", import.meta.url),
  "utf8",
)
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
  },
})

async function request(
  role,
  chapel,
  method,
  body,
  singleMass = false,
  local = false,
) {
  const client = {
    release() {},
    async query(sql) {
      let rows = []
      if (sql.includes("FROM templates template WHERE template.id")) {
        rows = [
          { ministry_id: "schola", status: "active", chapel_managed: !local },
        ]
      } else if (sql.includes("FROM templates template")) {
        rows = [
          {
            id: "mass",
            coordinator_ministry_id: singleMass || local ? "schola" : "servers",
            status: "active",
            system_key: singleMass ? "mass-schedule.low-mass" : null,
          },
        ]
      } else if (sql.includes("FROM template_ministries block")) {
        rows = (singleMass || local ? ["schola"] : ["servers", "schola"]).map(
          (ministry_id) => ({
            template_id: "mass",
            ministry_id,
          }),
        )
      } else if (
        sql.includes("SELECT ministry_id, name, system_key FROM templates")
      ) {
        rows = [
          {
            ministry_id: singleMass ? "schola" : "servers",
            system_key: singleMass ? "mass-schedule.high-mass" : null,
          },
        ]
      } else if (sql.includes("FROM template_ministries WHERE")) {
        rows = singleMass ? [] : [{}]
      } else if (sql.includes("FROM ministry_members")) {
        rows = [{ ministry_id: "schola" }]
      }
      return { rows, rowCount: rows.length }
    },
  }
  const modules = {
    "./template-scope": {
      chapelTemplatePredicate: () => "template.chapel_managed",
      hasTemplateScope: async () => true,
    },
    "../database": { getPool: () => ({ connect: () => client }) },
    "../request": { json: (data, status = 200) => ({ data, status }) },
    "./authorization": {
      getIdentityContext: () => ({ user: { global_role: role, id: "admin" } }),
      writeSchedulingAudit: async () => {},
      requireMinistryAccess: () => ({ canManage: true }),
    },
  }
  const exports = {}
  runInNewContext(outputText, {
    exports,
    URL,
    console,
    require: (id) => modules[id],
  })
  return exports.handleTemplates(
    new Request(
      "http://localhost/templates?ministryId=schola" +
        (chapel ? "&scope=chapel" : ""),
      {
        method,
        body: JSON.stringify(body),
      },
    ),
  )
}

test("shared participation is editable only through chapel administration", async () => {
  for (const role of ["member", "super_admin"]) {
    const result = await request(role, false, "GET")
    const [mass] = result.data.templates
    assert.equal(mass.canEditTemplate, false)
    assert.equal(mass.canEdit, true)
    assert.deepEqual([...mass.editableMinistryIds], ["schola"])
    for (const action of ["set_status", "delete_template", "update_template"]) {
      assert.equal(
        (await request(role, false, "PATCH", { templateId: "mass", action }))
          .status,
        403,
      )
    }
    assert.equal(
      (
        await request(role, false, "POST", {
          coordinatorMinistryId: "schola",
          ministries: [{ ministryId: "servers" }],
        })
      ).status,
      403,
    )
  }
  assert.equal((await request("member", true, "GET")).status, 403)
  assert.equal(
    (await request("super_admin", true, "GET")).data.templates[0]
      .canEditTemplate,
    true,
  )
})

test("Mass definitions stay at chapel level even with one participating ministry", async () => {
  for (const name of ["Low Mass", " SUNG   mass ", "High Mass"]) {
    assert.equal(
      (
        await request("super_admin", false, "POST", {
          name,
          coordinatorMinistryId: "schola",
        })
      ).status,
      403,
    )
  }
  const local = await request("super_admin", false, "GET", undefined, true)
  assert.equal(local.data.templates[0].canEditTemplate, false)
  assert.equal(local.data.templates[0].canEdit, true)
  assert.equal(
    (
      await request(
        "super_admin",
        false,
        "PATCH",
        { templateId: "mass", name: "Renamed" },
        true,
      )
    ).status,
    403,
  )
  assert.equal(
    (await request("super_admin", true, "GET", undefined, true)).data
      .templates[0].canEditTemplate,
    true,
  )
})

test("only super admins can move an active ministry template, even via direct API", async () => {
  const body = { action: "promote_to_chapel", templateId: "mass" }
  for (const role of ["owner", "member", "super_admin"]) {
    const view = await request(role, false, "GET", undefined, false, true)
    assert.equal(view.data.templates[0].canPromote, role === "super_admin")
    const result = await request(role, false, "PATCH", body, false, true)
    assert.equal(result.status, role === "super_admin" ? 200 : 403)
  }
  assert.equal(
    (
      await request(
        "owner",
        true,
        "PATCH",
        { templateId: "mass", action: "set_status" },
        false,
        true,
      )
    ).status,
    403,
  )
  assert.equal((await request("super_admin", false, "PATCH", body)).status, 409)
})

test(
  "chapel listing excludes local templates and preserves links when promoted",
  { skip: !process.env.MINISTRY_TEST_SOCKET },
  async (t) => {
    const socket = process.env.MINISTRY_TEST_SOCKET
    assert.match(socket, /^\/private\/tmp\/ministry-test-\w+$/)
    const { Client } = (await import("pg")).default
    const db = new Client({
      host: socket,
      port: 55488,
      user: "ministry_test",
      database: "postgres",
    })
    await db.connect()
    t.after(() => db.end())
    const { chapelTemplatePredicate, hasTemplateScope } =
      await import("../src/server/scheduling/template-scope.ts")
    await db.query(
      "CREATE SCHEMA scope_test; SET search_path TO scope_test; CREATE TABLE templates(id int PRIMARY KEY, ministry_id int, system_key text, name text); CREATE TABLE template_ministries(template_id int,ministry_id int); CREATE TABLE events(template_id int REFERENCES templates(id)); INSERT INTO templates VALUES(1,1,null,'Rehearsal'),(2,1,null,'Shared'),(3,2,null,'Sung Mass'),(4,3,'mass-schedule.low-mass','Daily'); INSERT INTO template_ministries VALUES(1,1),(2,1),(2,2); INSERT INTO events VALUES(1)",
    )
    const list = async () =>
      (
        await db.query(
          `SELECT id FROM templates template WHERE ${chapelTemplatePredicate(await hasTemplateScope(db))} ORDER BY id`,
        )
      ).rows.map((row) => row.id)
    assert.deepEqual(await list(), [2, 3, 4])
    await db.query(
      readFileSync(
        new URL(
          "../migrations/20261229_01_chapel_templates.sql",
          import.meta.url,
        ),
        "utf8",
      ),
    )
    assert.deepEqual(await list(), [2, 3, 4])
    await db.query("UPDATE templates SET chapel_managed=true WHERE id=1")
    assert.deepEqual(await list(), [1, 2, 3, 4])
    assert.equal(
      (await db.query("SELECT template_id FROM events")).rows[0].template_id,
      1,
    )
  },
)
