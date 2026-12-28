import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { StorageAdapter } from "grammy"
import { SessionData } from "@/common/types/sessionData"
import {
  applicationA,
  inboxThreads,
  inboxThread,
} from "./applicationInboxHarness"

export async function checkApplicationInboxCli(
  storage: StorageAdapter<SessionData>
) {
  const directory = await mkdtemp(join(tmpdir(), "dom-bot-inbox-"))
  const fixture = {
    synthetic: true,
    applicationId: applicationA,
    telegramUserId: 71001,
    privateChatId: 71001,
    replyToTelegramMessageId: 901,
    telegramMessageId: 10001,
    text: "SYNTHETIC_CLI_REPLY_10001",
    native: false,
    timeout: false,
  }
  let writes = 0
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += String(chunk)
    const input = JSON.parse(body)
    assert.deepEqual(input.apiClient, {
      name: "synthetic-bot",
      password: "synthetic-password",
    })
    let data: unknown
    if (req.url?.endsWith("/reply")) {
      writes++
      assert.equal(input.telegramMessageId, fixture.telegramMessageId)
      assert.equal(input.applicationId, fixture.applicationId)
      data = { accepted: true, stored: true, applicationId: applicationA }
    } else {
      data = {
        ...inboxThreads(),
        threads: [
          {
            ...inboxThread(),
            messages:
              writes && input.applicationId
                ? [
                    {
                      direction: "inbound",
                      text: fixture.text,
                      createdAt: "2026-10-28T09:00:00.000Z",
                    },
                  ]
                : [],
          },
        ],
      }
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify(data))
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    const address = server.address()
    assert.ok(address && typeof address !== "string")
    const path = join(directory, "fixtures.json")
    await writeFile(path, JSON.stringify([fixture]))
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/check-application-inbox.ts", path],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DOM_BOT_TEST_API_URL: `http://127.0.0.1:${address.port}`,
          API_CLIENT_NAME: "synthetic-bot",
          API_CLIENT_PASSWORD: "synthetic-password",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    )
    let output = ""
    child.stdout.on("data", (chunk) => {
      output += chunk
    })
    child.stderr.on("data", (chunk) => {
      output += chunk
    })
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000)
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject)
        child.once("close", resolve)
      })
      assert.equal(code, 0, output)
      assert.match(output, /"result":"passed"/)
      assert.equal(writes, 1)
      assert.equal(
        (await storage.read("71001/71001"))?.applicationMessaging
          ?.selectedApplicationId,
        applicationA
      )
    } finally {
      clearTimeout(timer)
    }
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await storage.delete("71001/71001")
    await rm(directory, { recursive: true, force: true })
  }
}
