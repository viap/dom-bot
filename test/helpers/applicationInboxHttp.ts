import assert from "node:assert/strict"
import { createServer } from "node:http"
import { setTimeout as delay } from "node:timers/promises"
import { BOT_TEXTS } from "@/common/enums/botTexts"
import { applicationInboxHarness } from "./applicationInboxHarness"

export function requireLoopback(url: string) {
  const parsed = new URL(url)
  assert.ok(
    parsed.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname),
    "Only a local synthetic HTTP API is allowed"
  )
  assert.equal(parsed.username, "")
  assert.equal(parsed.password, "")
  return parsed
}

// Deliberately break the downstream connection AFTER the upstream confirms
// the reply. It cannot resubmit a write. List and detail fail independently.
export async function startApplicationInboxFaultProxy(upstream: string) {
  const target = requireLoopback(upstream)
  const control = {
    reply: "pass" as "pass" | "drop" | "timeout",
    read: "pass" as "pass" | "list" | "detail",
  }
  const calls: Array<{
    path: string
    applicationId?: string
    messageId?: number
  }> = []
  const timers = new AbortController()
  const server = createServer(async (req, res) => {
    try {
      const path = req.url ?? ""
      assert.ok(
        [
          "/application-messages/reply",
          "/application-messages/threads",
        ].includes(path)
      )
      assert.equal(req.method, "POST")
      let body = ""
      for await (const chunk of req) body += String(chunk)
      const input = JSON.parse(body)
      calls.push({
        path,
        applicationId: input.applicationId,
        messageId: input.telegramMessageId,
      })
      if (
        path.endsWith("/threads") &&
        control.read === (input.applicationId ? "detail" : "list")
      ) {
        req.socket.destroy()
        return
      }
      const response = await fetch(new URL(path, target), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      })
      const data = await response.text()
      if (path.endsWith("/reply") && control.reply !== "pass") {
        // A test must not pass by losing an explicit refusal instead.
        const receipt = JSON.parse(data)
        if (receipt.accepted === true && receipt.stored === true) {
          if (control.reply === "timeout")
            await delay(11000, undefined, { signal: timers.signal }).catch(
              () => undefined
            )
          req.socket.destroy()
          return
        }
      }
      res.writeHead(response.status, { "content-type": "application/json" })
      res.end(data)
    } catch {
      if (!res.destroyed) {
        res.writeHead(502)
        res.end()
      }
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  return {
    url: `http://127.0.0.1:${address.port}`,
    control,
    calls,
    async close() {
      timers.abort()
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve()))
      )
    },
  }
}

export async function checkLostAckReadRecovery(
  h: ReturnType<typeof applicationInboxHarness>,
  proxy: Awaited<ReturnType<typeof startApplicationInboxFaultProxy>>,
  input: {
    applicationId: string
    native: boolean
    messageId: number
    text: string
    timeout?: boolean
  }
) {
  const { applicationId, native, messageId, text } = input
  proxy.control.reply = "pass"
  proxy.control.read = "pass"
  if (!native) await h.select(applicationId)
  const before = proxy.calls.length
  const selectedAt = (await h.snapshot())?.applicationMessaging?.selectedAt
  proxy.control.reply = input.timeout ? "timeout" : "drop"
  const started = Date.now()
  await h.send(text, messageId, native)
  if (input.timeout)
    assert.ok(
      Date.now() - started >= 9500,
      "Exercise the real 10-second Axios timeout"
    )
  assert.equal(h.texts().at(-1), BOT_TEXTS.APPLICATION_REPLY_UNKNOWN)
  assert.equal(
    (await h.snapshot())?.applicationMessaging?.selectedAt,
    selectedAt
  )
  proxy.control.read = "list"
  await h.list()
  assert.equal(h.texts().at(-1), BOT_TEXTS.APPLICATION_THREADS_FAILED)
  proxy.control.read = "pass"
  await h.list()
  assert.equal(h.texts().at(-1), BOT_TEXTS.APPLICATION_THREADS_TITLE)
  proxy.control.read = "detail"
  await h.select(applicationId)
  assert.equal(h.texts().at(-1), BOT_TEXTS.APPLICATION_THREADS_FAILED)
  assert.equal(
    (await h.snapshot())?.applicationMessaging?.selectedAt,
    selectedAt
  )
  proxy.control.read = "pass"
  const messagesBefore = h.texts().length
  await h.list()
  await h.select(applicationId)
  assert.equal(h.texts().at(-1), BOT_TEXTS.APPLICATION_REPLY_PROMPT)
  assert.equal(
    h.texts().slice(messagesBefore).join("\n").split(text).length - 1,
    1,
    "One original reply in recovered history"
  )
  const calls = proxy.calls.slice(before)
  assert.equal(calls.filter((c) => c.path.endsWith("/reply")).length, 1)
  assert.equal(
    calls.filter((c) => c.path.endsWith("/threads") && !c.applicationId).length,
    3
  )
  assert.equal(
    calls.filter((c) => c.path.endsWith("/threads") && c.applicationId).length,
    2
  )
  assert.equal(h.auth.length, 0)
}
