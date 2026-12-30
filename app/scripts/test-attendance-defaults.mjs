import test from "node:test"
import assert from "node:assert/strict"
import pg from "pg"
import {
  syncAttendanceCallRosters,
  loadAttendanceCallRecipients,
} from "../src/server/scheduling/attendance-calls.ts"

test(
  "expected attendance respects availability and switches to explicit RSVP with a deadline",
  {
    skip: !process.env.MINISTRY_TEST_SOCKET,
  },
  async (t) => {
    const db = new pg.Client({
      host: process.env.MINISTRY_TEST_SOCKET,
      port: 55488,
      user: "ministry_test",
      database: "postgres",
    })
    await db.connect()
    t.after(() => db.end())
    await db.query(`
    CREATE TEMP TABLE ministries AS SELECT gen_random_uuid() id, 'active'::text status;
    CREATE TEMP TABLE events AS SELECT gen_random_uuid() id, id ministry_id, 'ministry'::text visibility,
      'published'::text status, 'members'::text participation_type, now()+interval '3 days' start_time,
      now()+interval '4 days' end_time, null::timestamptz confirmation_deadline_at,
      gen_random_uuid() created_by, 'Meeting'::text title, ''::text location, now() created_at, now() published_at FROM ministries;
    CREATE TEMP TABLE ministry_accounts AS SELECT gen_random_uuid() id, n::text first_name, ''::text last_name,
      'active'::text status, false is_volunteer_profile FROM generate_series(1,4) n;
    CREATE TEMP TABLE ministry_members AS SELECT gen_random_uuid() id, m.id ministry_id, a.id user_id,
      'active'::text status, now() joined_at FROM ministries m, ministry_accounts a;
    CREATE TEMP TABLE event_responsibilities AS SELECT gen_random_uuid() id, id event_id, ministry_id,
      'open'::text status, 'all_available_members'::text assignment_mode, 'Expected ministry attendance'::text name,
      null::uuid template_responsibility_id, 1000 sort_order, 0 relative_start_minutes,
      null::uuid required_group_id, null::uuid required_ministry_level_id FROM events;
    CREATE TEMP TABLE event_ministries(id uuid, event_id uuid, ministry_id uuid);
    CREATE TEMP TABLE event_ministry_groups(event_ministry_id uuid,group_id uuid);
    CREATE TEMP TABLE ministry_group_members(group_id uuid,ministry_member_id uuid);
    CREATE TEMP TABLE managed_profiles(child_user_id uuid,guardian_user_id uuid,status text);
    CREATE TEMP TABLE ministry_alerts(dedupe_key text);
    CREATE TEMP TABLE responsibility_assignments(id uuid default gen_random_uuid(),event_id uuid, responsibility_id uuid,
      user_id uuid, quantity int, status text, assigned_by uuid, signup_source text, notify_email boolean,
      confirmed_at timestamptz, updated_at timestamptz, UNIQUE(responsibility_id,user_id));
    CREATE TEMP TABLE availability_blocks AS SELECT a.id user_id, 'active'::text status,
      CASE WHEN first_name='2' THEN m.id WHEN first_name='3' THEN gen_random_uuid() END ministry_id,
      current_date start_date, current_date+6 end_date FROM ministry_accounts a, ministries m WHERE first_name!='4';
    INSERT INTO events SELECT gen_random_uuid(), ministry_id, visibility, status, participation_type,start_time,
      end_time,null,created_by,'Duty',location,created_at,published_at FROM events;
    INSERT INTO event_responsibilities SELECT gen_random_uuid(),id,ministry_id,'open','standard','Duty',null,0,0 FROM events WHERE title='Duty';
    INSERT INTO responsibility_assignments(event_id,responsibility_id,user_id,status)
      SELECT r.event_id,r.id,a.id,'assigned' FROM event_responsibilities r,ministry_accounts a WHERE r.name='Duty' AND a.first_name='4';
  `)
    const id = (await db.query("SELECT id FROM events WHERE title='Meeting'"))
      .rows[0].id
    async function roster() {
      await syncAttendanceCallRosters(db, id)
      return (
        await db.query(
          "SELECT first_name FROM responsibility_assignments r JOIN ministry_accounts a ON a.id=r.user_id WHERE r.event_id=$1 AND r.status='assigned' ORDER BY first_name",
          [id],
        )
      ).rows.map((row) => row.first_name)
    }
    // Adding a qualified row after a broad call can give it a sort order above 1000.
    for (const field of ["required_group_id", "required_ministry_level_id"]) {
      await db.query(
        `UPDATE event_responsibilities SET ${field}=gen_random_uuid() WHERE event_id=$1`,
        [id],
      )
      assert.deepEqual(await roster(), [])
      await db.query(
        `UPDATE event_responsibilities SET ${field}=null WHERE event_id=$1`,
        [id],
      )
    }
    assert.deepEqual(await roster(), ["3"])
    const notices = await loadAttendanceCallRecipients(db, id, null)
    assert.equal(notices.rowCount, 1)
    assert.equal(notices.rows[0].confirmation_deadline_at, null)
    await db.query(
      "UPDATE events SET confirmation_deadline_at=now()+interval '1 day' WHERE id=$1",
      [id],
    )
    assert.deepEqual(await roster(), ["1", "2", "3", "4"])
    assert.equal((await loadAttendanceCallRecipients(db, id, null)).rowCount, 4)
    await db.query(
      "UPDATE events SET confirmation_deadline_at=null WHERE id=$1",
      [id],
    )
    assert.deepEqual(await roster(), ["3"])
    await db.query("UPDATE availability_blocks SET status='cancelled'")
    assert.deepEqual(await roster(), ["1", "2", "3"])
    await db.query(
      "UPDATE responsibility_assignments SET status='declined' WHERE event_id=$1",
      [id],
    )
    assert.deepEqual(await roster(), [])
  },
)

import {
  attendanceMode,
  changeAttendanceMode,
  rosterHeading,
} from "../src/react/utils/attendanceMode.js"

test("group attendance survives reload and can switch to a level-only roster", () => {
  const group = changeAttendanceMode(
    {
      assignmentMode: "standard",
      requiredLevelId: "four",
      quantityNeeded: 4,
    },
    "all_group_members",
  )
  assert.equal(attendanceMode(group), "all_group_members")
  const saved = {
    assignmentMode: group.assignmentMode,
    requiredGroupId: "schola",
    requiredLevelId: group.requiredLevelId,
  }
  assert.equal(attendanceMode(saved), "all_group_members")
  assert.equal(
    rosterHeading({
      ...saved,
      requiredGroupName: "Schola",
      requiredLevelRank: 4,
    }),
    "Schola · Level 4+",
  )
  assert.equal(rosterHeading({ ...saved, requiredGroupName: "Choir" }), "Choir")
  const ministry = changeAttendanceMode(saved, "all_available_members")
  assert.equal(ministry.requiredGroupId, "")
  assert.equal(ministry.requiredLevelId, "four")
  assert.equal(rosterHeading({ ...ministry, requiredLevelRank: 4 }), "Level 4+")
  assert.equal(rosterHeading(ministry), "All ministry members")
  const position = changeAttendanceMode(saved, "standard")
  assert.equal(position.requiredGroupId, "schola")
  assert.equal(position.name, "")
  assert.equal(attendanceMode(position), "standard")
})

import { matchTemplateRows } from "../src/server/scheduling/template-matching.ts"

test("two attendance groups retain separate event rows when a template is reapplied", () => {
  const schola = {
    id: "s",
    ministry_id: "music",
    name: "Expected ministry attendance",
    assignment_mode: "all_available_members",
    responsibility_type: "position",
    required_group_id: "schola",
    required_ministry_level_id: "three",
  }
  const choir = {
    ...schola,
    id: "c",
    required_group_id: "choir",
    required_ministry_level_id: "two",
  }
  const existing = { ...choir, id: "existing", template_responsibility_id: "c" }
  const match = (next) => matchTemplateRows([existing], next, "music")
  assert.deepEqual(match([schola, choir]), [undefined, existing])
  assert.deepEqual(match([choir, schola]), [existing, undefined])
  assert.deepEqual(match([{ ...choir, id: "new" }, choir]), [
    undefined,
    existing,
  ])
  assert.deepEqual(
    match([
      { ...choir, id: "x" },
      { ...choir, id: "y" },
    ]),
    [existing, undefined],
  )
  assert.deepEqual(
    match([{ ...choir, id: "x", required_ministry_level_id: "three" }]),
    [undefined],
  )
})

import { groupAttendanceSelector } from "../src/server/scheduling/group-attendance.ts"

test("explicit group members appear once when the other group automatically includes everyone", () => {
  const select = groupAttendanceSelector()
  const schola = {
    ministry_id: "music",
    assignment_mode: "all_available_members",
    required_group_id: "schola",
  }
  const choir = { ...schola, required_group_id: "choir", automatic_group: true }
  const all = Array.from({ length: 12 }, (_, i) => String(i))
  assert.deepEqual(select(schola, all.slice(0, 5)), all.slice(0, 5))
  assert.deepEqual(select(choir, all), all.slice(5))
  assert.deepEqual(select({ ...choir, ministry_id: "other" }, all), all)
  assert.deepEqual(select({ ...choir, assignment_mode: "standard" }, all), all)
  assert.deepEqual(groupAttendanceSelector()(choir, all), all)
})
