import assert from "node:assert/strict"
import { createServer } from "node:http"
import { after, before, describe, it } from "node:test"
import { SessionData } from "@/common/types/sessionData"
import {
  applicationA,
  applicationInboxHarness,
  inboxThreads,
  inboxThread,
} from "../helpers/applicationInboxHarness"
import {
  checkLostAckReadRecovery,
  startApplicationInboxFaultProxy,
} from "../helpers/applicationInboxHttp"
import { CloningSessionStorage } from "../helpers/cloningSessionStorage"

// Actual loopback HTTP and actual Axios timeouts; the application side is a
// synthetic fixture. The exported scenario also runs against the real API DB.
describe("MSG-06/08/09 HTTP transport", () => {
  const received = new Map<
    number,
    { text: string; privateChatId: string; telegramUserId: string }
  >()
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += String(chunk)
    const input = JSON.parse(body)
    assert.deepEqual(input.apiClient, {
      name: "synthetic-bot",
      password: "synthetic-password",
    })
    let data: unknown
    if (req.url === "/application-messages/reply") {
      assert.equal(input.privateChatId, "201")
      assert.equal(input.telegramUserId, "101")
      assert.equal(
        Boolean(input.applicationId) !==
          Boolean(input.replyToTelegramMessageId),
        true
      )
      received.set(input.telegramMessageId, input)
      data = { accepted: true, stored: true, applicationId: applicationA }
    } else {
      assert.equal(req.url, "/application-messages/threads")
      data = {
        ...inboxThreads(),
        threads: [
          {
            ...inboxThread(),
            messages: input.applicationId
              ? [...received.values()].map((r) => ({
                  direction: "inbound",
                  text: r.text,
                  createdAt: "2026-10-28T09:00:00.000Z",
                }))
              : [],
          },
        ],
      }
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify(data))
  })
  let proxy: Awaited<ReturnType<typeof startApplicationInboxFaultProxy>>
  const previous = {
    API_URL: process.env.API_URL,
    API_CLIENT_NAME: process.env.API_CLIENT_NAME,
    API_CLIENT_PASSWORD: process.env.API_CLIENT_PASSWORD,
  }
  before(async () => {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    const address = server.address()
    assert.ok(address && typeof address !== "string")
    proxy = await startApplicationInboxFaultProxy(
      `http://127.0.0.1:${address.port}`
    )
    process.env.API_URL = proxy.url
    process.env.API_CLIENT_NAME = "synthetic-bot"
    process.env.API_CLIENT_PASSWORD = "synthetic-password"
  })
  after(async () => {
    await proxy?.close()
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  for (const native of [true, false]) {
    for (const timeout of [false, true]) {
      it(
        `${native ? "native" : "selected"}: ${
          timeout ? "real 10s timeout" : "lost socket acknowledgement"
        }, separate list/detail failure and read recovery`,
        { timeout: 20000 },
        async (t) => {
          t.mock.method(console, "error", () => undefined)
          received.clear()
          const h = applicationInboxHarness(
            new CloningSessionStorage<SessionData>()
          )
          await checkLostAckReadRecovery(h, proxy, {
            applicationId: applicationA,
            native,
            timeout,
            messageId: 700,
            text: "SYNTHETIC_REPLY_UNIQUE_700",
          })
          assert.equal(received.size, 1)
          assert.equal(received.get(700)?.text, "SYNTHETIC_REPLY_UNIQUE_700")
        }
      )
    }
  }
})
