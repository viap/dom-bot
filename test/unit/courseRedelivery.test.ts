import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import type { AddressInfo } from "node:net"
import { it } from "node:test"
import { safeCourseExternal } from "@/api/common/courseOutcome"
import { transitionCourse } from "@/api/common/transitionCourse"
import { getTherapyRequest } from "@/api/controllerTherapyRequests/getTherapyRequest"
import { makeContext, makeFakeConversation } from "../helpers/fakeConversation"
import { makeTherapyRequest } from "../helpers/fixtures"
import { entryId, receipt, requestId, version } from "../helpers/courseApi"

it("a lost HTTP reply permits a read and an explicitly repeated original confirmation", async (t) => {
  const command = {
    action: "archive",
    expectedVersion: version,
    comment: "PRIVATE_COMMENT",
  } as const
  const calls: string[] = []
  const bodies: unknown[] = []
  const server = createServer(async (req, res) => {
    calls.push(req.method + " " + req.url)
    res.setHeader("Content-Type", "application/json")
    if (req.headers.authorization !== "Bearer synthetic-owner") {
      res.writeHead(403).end("{}")
      return
    }
    if (req.method === "GET") {
      res.end(
        JSON.stringify({
          ...makeTherapyRequest({ _id: requestId, accepted: true }),
          ...receipt,
          expectedVersion: "d".repeat(64),
          allowedActions: ["restore"],
          history: [],
        })
      )
      return
    }
    let body = ""
    for await (const part of req) body += part
    bodies.push(JSON.parse(body))
    if (bodies.length === 1) {
      req.socket.destroy()
      return
    }
    if (JSON.stringify(bodies[0]) !== JSON.stringify(bodies[1])) {
      res
        .writeHead(409)
        .end(JSON.stringify({ statusCode: 409, code: "VERSION_STALE" }))
      return
    }
    res.end(JSON.stringify(receipt))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
  )
  const original = process.env.API_URL
  process.env.API_URL =
    "http://127.0.0.1:" + (server.address() as AddressInfo).port
  t.after(() => {
    if (original === undefined) delete process.env.API_URL
    else process.env.API_URL = original
  })
  const ctx = makeContext({ session: { token: "synthetic-owner" } })
  const conversation = makeFakeConversation() as never
  const lost = await safeCourseExternal(conversation, "write", () =>
    transitionCourse(ctx, { entryId }, command)
  )
  assert.deepEqual(lost, { kind: "unknownOutcome", reason: "transport" })
  assert.equal(calls.length, 1)
  const detail = await getTherapyRequest(ctx, requestId)
  assert.notEqual(detail.expectedVersion, command.expectedVersion)
  assert.equal(bodies.length, 1)
  const repeat = await safeCourseExternal(conversation, "write", () =>
    transitionCourse(ctx, { requestId }, command)
  )
  assert.deepEqual(repeat, { kind: "success", value: receipt, source: "live" })
  assert.deepEqual(calls, [
    "POST /psychologists/me/clients/" + entryId + "/archive",
    "GET /therapy-requests/" + requestId,
    "POST /therapy-requests/" + requestId + "/archive",
  ])
  assert.deepEqual(
    bodies,
    Array(2).fill({ expectedVersion: version, comment: "PRIVATE_COMMENT" })
  )
})
