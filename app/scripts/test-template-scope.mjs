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

async function request(role, chapel, method, body, singleMass = false) {
  const client = {
    release() {},
    async query(sql) {
      let rows = []
      if (sql.includes("FROM templates template")) {
        rows = [
          {
            id: "mass",
            coordinator_ministry_id: singleMass ? "schola" : "servers",
            status: "active",
            system_key: singleMass ? "mass-schedule.low-mass" : null,
          },
        ]
      } else if (sql.includes("FROM template_ministries block")) {
        rows = (singleMass ? ["schola"] : ["servers", "schola"]).map(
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
    "../database": { getPool: () => ({ connect: () => client }) },
    "../request": { json: (data, status = 200) => ({ data, status }) },
    "./authorization": {
      getIdentityContext: () => ({ user: { global_role: role, id: "admin" } }),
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
