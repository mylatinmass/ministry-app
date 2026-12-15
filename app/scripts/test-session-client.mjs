import test from "node:test"
import assert from "node:assert/strict"
import { restoreSession, signOutDevice, ministryFetch } from "../src/react/utils/deviceSession.js"

const token = (exp, profile = "guardian") =>
  "test." + Buffer.from(JSON.stringify({ sid:"session", remembered:true, activeProfileUserId:profile, exp })).toString("base64url") + ".test"
const values = new Map()
globalThis.location = new URL("https://ministry.test/")
globalThis.sessionStorage = {
  getItem: key => values.get(key) ?? null,
  setItem: (key,value) => values.set(key,value),
  removeItem: key => values.delete(key),
}
globalThis.window = { dispatchEvent: () => {} }
const key = "ministry_jwt"
test("cold start, single renewal across requests, profile preservation and recovery", async () => {
  let requests = 0
  const valid = token(Date.now()/1000+900)
  window.fetch = async () => { requests++; return Response.json({ token:valid }) }
  assert.deepEqual(await Promise.all([restoreSession(),restoreSession()]),[valid,valid])
  assert.equal(requests,1)
  const child = token(0,"child")
  values.set(key, child)
  window.fetch = async () => { throw new Error("offline") }
  await assert.rejects(restoreSession(), /offline/)
  assert.equal(values.get(key),child)
  const renewed = token(Date.now()/1000+900,"child")
  window.fetch = async (_,options) => {
    assert.equal(JSON.parse(options.body).profileId,"child")
    return Response.json({token:renewed})
  }
  assert.equal(await restoreSession(),renewed)
  await assert.rejects(ministryFetch("/api/ministry-profile",{headers:{Authorization:"Bearer "+valid}}), /Session changed/)
  window.fetch = async (_,options) => {
    assert.equal(options.headers.get("Authorization"),"Bearer "+renewed)
    return Response.json({valid:true})
  }
  assert.equal((await ministryFetch("/api/ministry-profile",{headers:{Authorization:"Bearer "+child}})).status,200)
  window.fetch = async () => Response.json({success:true})
  await signOutDevice()
  assert.equal(values.has(key),false)
  values.set(key,child)
  window.fetch = async () => Response.json({}, {status:401})
  assert.equal(await restoreSession(),null)
  assert.equal(values.has(key),false)
})
