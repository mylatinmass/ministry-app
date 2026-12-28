import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
const require = createRequire(import.meta.url)
function load(file, name) {
  const path = require.resolve("../src/server/legacy/" + file)
  const local = createRequire(path)
  const dependencies = {
    "./helper/ministry-invitation-email": { sendMinistryInvitationEmail: async () => { throw Error("Unexpected email") } },
    "./helper/klaviyo-profile-sync": { queueKlaviyoProfileSync: async () => {} },
    "./helper/ministry-leave-assignments": { restoreMinistryLeaveAssignments: async () => {} },
    "./helper/device-session": { issueSession: async () => ({ token: "session" }) },
  }
  return new Function("require","exports",readFileSync(path,"utf8")+"\nreturn "+name)(id=>dependencies[id] || local(id),{})
}
const create = load("ministry-members.js","createInvitation")
const accept = load("ministry-invitation-response.js","acceptInvitation")
const { hashInvitationToken } = require("../src/server/legacy/helper/ministry-invitations")
const ministry = { id:"ministry",name:"Choir" }
const admin = { id:"admin" }
const body = { email:"new@example.test", ministryIds:[ministry.id], delivery:"link" }
const event = { headers: { host:"example.test" } }
test("direct invites require management of all ministries",async()=>{
  assert.equal((await create({},event,admin,admin,[],body)).statusCode,403)
})
test("a copied invite creates active membership once without an access request",async()=>{
  let invitation, joins=0, allowed=false
  const client = {query:async(sql,args)=>{
    if (sql.includes("ministry_access_requests")) {
      assert.match(sql, /UPDATE ministry_access_requests SET status='approved'/)
      assert.match(sql, /WHERE status='pending' AND lower\(trim\(email\)\)=\$2 AND source_ministry_id=ANY/)
      assert.deepEqual(args, ["admin", body.email, ["ministry"]])
    }
    let rows=[]
    if(sql.includes("INSERT INTO ministry_invitations")) {
      invitation={id:"invite",requested_by:args[3],email:args[0],token_hash:args[2],expires_at:args[4],status:"pending",account_required:true}
      rows=[invitation]
    } else if(sql.includes("WHERE invitation.token_hash")) {
      if(args[0]===invitation.token_hash) rows=[invitation]
    } else if(sql.includes("FROM ministry_invitation_items item")) rows=[ministry]
    else if(sql.includes("JOIN ministry_accounts sender")) {
      assert.deepEqual(args,["admin",["ministry"]])
      if(allowed) rows=[ministry]
    }
    else if(sql.includes("INSERT INTO ministry_accounts")) rows=[{id:"new",username:"newperson"}]
    else if(sql.includes("INSERT INTO ministry_members (")) {
      assert.match(sql,/'member', 'active'/)
      assert.deepEqual(args,["ministry","new"])
      joins++
    } else if(sql.includes("UPDATE ministry_invitations")) invitation.status="accepted"
    return {rows,rowCount:rows.length}
  }}
  const result=await create(client,event,admin,admin,[ministry],body)
  assert.equal(result.statusCode,201)
  const url=new URL(JSON.parse(result.body).invitationUrl)
  assert.equal(url.pathname,"/invite")
  const token=new URLSearchParams(url.hash.slice(1)).get("token")
  assert.equal(hashInvitationToken(token),invitation.token_hash)
  const profile={username:"newperson",firstName:"New",lastName:"Person",phone:"5555555555",password:"example-only"}
  assert.equal((await accept(client,token,profile,"test",null,{})).statusCode,400)
  assert.equal((await accept(client,token,{...profile,minorApprovalConfirmed:true},"test",null,{})).statusCode,400)
  invitation.minor_approved=true
  assert.equal((await accept(client,token,{...profile,ageConfirmed:true},"test",null,{})).statusCode,400)
  invitation.minor_approved=false
  profile.ageConfirmed=true
  assert.equal((await accept(client,token,{...profile,ministryIds:["other"],requested_by:"other"},"test",null,{})).statusCode,403)
  assert.equal(joins,0)
  allowed=true
  const response=await accept(client,token,profile,"test",null,{})
  assert.equal(response.statusCode,200)
  assert.equal(JSON.parse(response.body).token,"session")
  assert.equal((await accept(client,token,profile,"test",null,{})).statusCode,409)
  assert.equal(joins,1)
})
