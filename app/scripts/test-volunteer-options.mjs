import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { build } from "esbuild"
import pg from "pg"
import test from "node:test"

const root = "src/server/scheduling"
const source = await readFile(root + "/volunteers.ts", "utf8")
const bundle = await build({
  stdin: { contents: source + `
    export { loadPublicEvent, createVolunteerSignup, setPublicMemberSignup }
    export * from "./volunteer-options"
  `, loader: "ts", resolveDir: root },
  plugins: [{ name: "isolate", setup(api) {
    api.onResolve({ filter: /\/(legacy-auth|database|request)$/ }, () => ({ path: "stub", namespace: "mock" }))
    api.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: `
      export const getPool = null, json = null, getLegacyAuth = null
    ` }))
  } }],
  bundle: true, write: false, format: "esm",
})
const api = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64"))

test("12 consecutive shifts cross midnight and end 12 hours later", () => {
  const start = new Date("2099-01-02T00:30Z")
  const options = api.volunteerOptions({responsibilityType:"time_slot", quantityNeeded:12})
  const rows = api.expandShifts([{responsibility_type:"time_slot", quantity_needed:12, volunteer_options:options}])
  assert.equal(rows.length, 12)
  assert.equal(rows[11].relative_start_minutes, 660)
  assert.equal(api.shiftEnd(start, start, rows).toISOString(), "2099-01-02T12:30:00.000Z")
  assert.throws(() => api.signupDetails({}, {}, {contribution:"disabled"}))
  assert.throws(() => api.signupDetails({contributions_enabled:true}, {}, {contribution:"x".repeat(151)}))
})

test("staffing changes openings independently of duration", () => {
  const start = new Date("2099-01-02T00:30Z")
  const input = { responsibilityType: "time_slot", quantityNeeded: 12, peoplePerSlot: 2 }
  const template = [{ responsibility_type: "time_slot", quantity_needed: 12, volunteer_options: api.volunteerOptions(input) }]
  const rows = api.expandShifts(template)
  assert.equal(rows.length, 12)
  assert.equal(rows.reduce((n, row) => n + row.quantity_needed, 0), 24)
  assert.equal(rows[1].relative_start_minutes, 60)
  for (const source of [template, rows]) assert.equal(api.shiftEnd(start, start, source).toISOString(), "2099-01-02T12:30:00.000Z")
  assert.throws(() => api.volunteerOptions({ ...input, peoplePerSlot: 0 }))
  assert.deepEqual(api.volunteerOptions({ ...input, responsibilityType: "food" }), {unit:"piece"})
})

test("application role signup, privacy, remaining units, cancellation and conflicts", {skip: !process.env.MINISTRY_TEST_SOCKET}, async () => {
  const db = new pg.Client({host:process.env.MINISTRY_TEST_SOCKET, port:55488, user:"ministry_test", database:"postgres"})
  await db.connect()
  try {
    await db.query(`
      BEGIN;
      CREATE ROLE ministry_app;
      CREATE TABLE template_responsibilities(id uuid);
      CREATE TABLE events(id uuid primary key default gen_random_uuid(), title text, description text, location text,
        ministry_id uuid, signup_code text, signup_open boolean, status text, visibility text, participation_type text, start_time timestamptz, end_time timestamptz);
      CREATE TABLE event_responsibilities(id uuid primary key default gen_random_uuid(), event_id uuid,name text,description text,
        responsibility_type text, quantity_needed int, unlimited_capacity boolean default false, approval_required boolean default false,
        relative_start_minutes int default 0, sort_order int default 0, status text default 'open',is_public_assignment boolean default true,updated_at timestamptz);
      CREATE TABLE responsibility_assignments(id uuid primary key default gen_random_uuid(),event_id uuid,responsibility_id uuid,user_id uuid,
        volunteer_name text,volunteer_email text,volunteer_phone text,quantity int,notes text,status text,signup_source text,notify_email boolean,
        notify_sms boolean,confirmed_at timestamptz,volunteer_email_consent_at timestamptz,volunteer_sms_consent_at timestamptz,
        volunteer_signup_terms_at timestamptz,created_at timestamptz default now(),updated_at timestamptz);
      CREATE UNIQUE INDEX member_idx ON responsibility_assignments(responsibility_id,user_id) WHERE user_id IS NOT NULL;
      CREATE TABLE ministry_accounts(id uuid,first_name text,last_name text,email text,phone text,telephone text);
      CREATE TABLE ministry_members(ministry_id uuid,user_id uuid,level text,status text);
      CREATE TABLE ministry_audit_log(actor_user_id uuid,active_profile_user_id uuid,action text,entity_type text,
        entity_id uuid,ministry_id uuid,before_data jsonb,after_data jsonb,metadata jsonb);
      GRANT INSERT ON ministry_audit_log TO ministry_app;
      GRANT SELECT ON ministry_members TO ministry_app;
      CREATE TABLE ministries(id uuid,name text);
      CREATE TABLE event_public_notes(event_id uuid,notes text);
      CREATE TABLE event_room_reservations(event_id uuid,room_id uuid);
      CREATE TABLE chapel_rooms(id uuid,name text,sort_order int);
      GRANT SELECT ON ministry_accounts,ministries,event_public_notes,event_room_reservations,chapel_rooms TO ministry_app;
    `)
    await db.query(await readFile("migrations/20261217_05_volunteer_options.sql","utf8"))
    await db.query("SET LOCAL ROLE ministry_app")
    await db.query("INSERT INTO template_responsibilities DEFAULT VALUES RETURNING volunteer_options")
    const event = (await db.query(`INSERT INTO events(title,signup_code,signup_open,status,visibility,participation_type,start_time,end_time)
      VALUES ('Dinner','test',true,'published','public','volunteers','2099-01-01','2099-01-02') RETURNING *`)).rows[0]
    assert.equal(event.contributions_enabled,false)
    const [food,open,a,b,c] = (await db.query(`INSERT INTO event_responsibilities(event_id,name,responsibility_type,quantity_needed,volunteer_options,relative_start_minutes) VALUES
      ($1,'Ice','food',5,'{"unit":"bag"}',0), ($1,'Dish','task',1,'{"open":true}',0),
      ($1,'A','time_slot',2,'{"minutes":30}',0), ($1,'B','time_slot',2,'{"minutes":30}',30), ($1,'C','time_slot',2,'{"minutes":30}',15) RETURNING id`,[event.id])).rows.map(row=>row.id)
    const guest = {code:"test", name:"GuestName",phone:"5555555555",termsAccepted:true,notes:"private"}
    const sign = (ids,details) => api.createVolunteerSignup(db,{...guest,responsibilityIds:ids,details})
    await sign([open,food],{[open]:{contribution:"Pulled pork"},[food]:{quantity:4}})
    const read = context => api.loadPublicEvent(db,"test",context)
    const member = {user:{id:crypto.randomUUID()},actor:{id:crypto.randomUUID()}}
    const publicView = await read()
    assert.doesNotMatch(JSON.stringify(publicView),/GuestName|5555555555|private/)
    assert.match(JSON.stringify(publicView),/Pulled pork/)
    assert.match(JSON.stringify(await read(member)),/GuestName/)
    const remaining = async () => (await read()).responsibilities.find(t=>t.id===food).availableSlots
    assert.equal(await remaining(),1)
    const claim = (id,options={},selected=true) => api.setPublicMemberSignup(db,member,event.id,id,selected,options)
    await assert.rejects(claim(food,{quantity:2}),{status:409})
    await db.query("UPDATE events SET contributions_enabled=true")
    await claim(food,{quantity:1,contribution:"Crushed ice"})
    assert.equal(await remaining(),0)
    assert.match(JSON.stringify(await read()),/Crushed ice/)
    await claim(food,{},false)
    assert.equal(await remaining(),1)
    assert.doesNotMatch(JSON.stringify(await read()),/Crushed ice/)
    await assert.rejects(sign([a,c]),{status:409})
    await sign([a,b])
    await assert.rejects(sign([c]),{status:409})
    await claim(a)
    await assert.rejects(claim(c),{status:409})
    await assert.rejects(claim(c,{forceConflict:true}),{status:403})
    member.user.global_role="super_admin"
    await claim(c,{forceConflict:true})
    await db.query("UPDATE event_responsibilities SET quantity_needed=3 WHERE id=$1",[open])
    guest.phone="5554443333"
    await sign([open,food],{[open]:{contribution:"Cake"},[food]:{quantity:1,contribution:"Extra ice"}})
    const list = await read()
    assert.equal(list.responsibilities.find(t=>t.id===open).entries.find(item=>item.contribution==="Cake").contribution,"Cake")
    assert.equal(list.responsibilities.find(t=>t.id===food).entries.find(item=>item.contribution==="Extra ice").contribution,"Extra ice")
  } finally {
    await db.query("ROLLBACK")
    await db.end()
  }
})
