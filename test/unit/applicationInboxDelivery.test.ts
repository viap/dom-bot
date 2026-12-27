import assert from "node:assert/strict"
import { it } from "node:test"
import {
  applicationA,
  applicationInboxHarness,
} from "../helpers/applicationInboxHarness"
import { CloningSessionStorage } from "../helpers/cloningSessionStorage"
import { SessionData } from "@/common/types/sessionData"
import {
  deliverClaimedApplicationMessage,
  runApplicationMessageCycle,
} from "@/components/ApplicationMessageListener/applicationMessageListener"

for (const outcome of ["success", "429"] as const) {
  it(`preserves ${outcome} handling when Telegram returns concurrently with abort`, async () => {
    const controller = new AbortController()
    const h = applicationInboxHarness(new CloningSessionStorage<SessionData>(), {
      telegram: () => {
        controller.abort()
        return outcome === "success"
          ? { ok: true, result: true }
          : {
              ok: false,
              error_code: 429,
              description: "Synthetic rate limit",
              parameters: { retry_after: 1 },
            }
      },
    })
    // Match grammY v1's older signal type, as getUpdateAbortSignal does.
    const signal = controller.signal as Parameters<
      typeof h.bot.api.answerCallbackQuery
    >[2]
    const request = h.bot.api.answerCallbackQuery(
      "synthetic-callback",
      {},
      signal
    )
    if (outcome === "success") assert.equal(await request, true)
    else await assert.rejects(request, /Telegram request aborted/)
    assert.equal(h.calls.length, 1)
    await assert.rejects(
      h.bot.api.answerCallbackQuery("synthetic-next", {}, signal),
      /Telegram request aborted/
    )
    assert.equal(h.calls.length, 1)
  })
}

it("MSG-01/05: an uncertain claimed delivery makes one Telegram attempt with the global retry installed", async () => {
  const h = applicationInboxHarness(new CloningSessionStorage<SessionData>(), {
    telegram: () => ({
      ok: false,
      error_code: 500,
      description: "Synthetic server failure",
    }),
  })
  const reports: unknown[] = []
  await deliverClaimedApplicationMessage(
    h.bot,
    {
      id: "claim-synthetic",
      applicationId: applicationA,
      privateChatId: "201",
      text: "Synthetic outbound",
    },
    async (report) => {
      reports.push(report)
    }
  )
  assert.equal(h.calls.length, 1)
  assert.deepEqual(reports, [
    {
      messageId: "claim-synthetic",
      status: "unknown",
      errorCode: "delivery_transport_unknown",
    },
  ])
})

it("MSG-01: preserves the existing bounded 429 retry contract for queued outbound delivery", async () => {
  const h = applicationInboxHarness(new CloningSessionStorage<SessionData>(), {
    telegram: () => ({
      ok: false,
      error_code: 429,
      description: "Synthetic rate limit",
      parameters: { retry_after: 0 },
    }),
  })
  const reports: unknown[] = []
  await deliverClaimedApplicationMessage(
    h.bot,
    {
      id: "claim-synthetic",
      applicationId: applicationA,
      privateChatId: "201",
      text: "Synthetic outbound",
    },
    async (report) => {
      reports.push(report)
    }
  )
  assert.equal(h.calls.length, 4)
  assert.deepEqual(reports, [
    {
      messageId: "claim-synthetic",
      status: "failed",
      errorCode: "telegram_429",
    },
  ])
})

it("MSG-01/05: denied/disabled claims never send; an old report is flushed without a new claim or resend", async (t) => {
  t.mock.method(console, "error", () => undefined)
  const h = applicationInboxHarness(new CloningSessionStorage<SessionData>())
  let claims = 0
  let reports = 0
  let lost = true
  const dependencies = {
    claim: async () => {
      claims++
      return { enabled: false, message: null }
    },
    report: async () => {
      reports++
      if (lost) throw new Error("Lost report acknowledgement")
    },
    deliver: deliverClaimedApplicationMessage,
    pollingDelay: 1000,
  }
  await runApplicationMessageCycle(
    h.bot,
    { consecutiveFailures: 0 },
    dependencies
  )
  assert.equal(claims, 1)
  const pendingReport = {
    messageId: "old-claim",
    status: "sent" as const,
    telegramMessageId: 700,
  }
  const first = await runApplicationMessageCycle(
    h.bot,
    { consecutiveFailures: 0, pendingReport },
    dependencies
  )
  assert.deepEqual(first.pendingReport, pendingReport)
  lost = false
  const second = await runApplicationMessageCycle(h.bot, first, dependencies)
  assert.equal(second.pendingReport, undefined)
  assert.equal(claims, 1)
  assert.equal(reports, 2)
  assert.equal(h.calls.length, 0)
})
