import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { HttpError } from "grammy"
import { BOT_TEXTS } from "@/common/enums/botTexts"
import { SessionData } from "@/common/types/sessionData"
import { AUTO_RETRY_OPTIONS, sessionInit } from "@/createDomBot"
import { CloningSessionStorage } from "../helpers/cloningSessionStorage"
import {
  applicationA,
  applicationB,
  applicationInboxHarness,
  checkApplicationThreadSwitch,
  checkInterruptedThreadPrompt,
  inboxThreads,
  inboxThread,
} from "../helpers/applicationInboxHarness"
import { key } from "../helpers/menuRecovery"
import { applicationReplyCallback } from "@/common/utils/applicationMessaging"
import {
  createApplicationMessageReplyMiddleware,
  formatApplicationThreadTranscript,
} from "@/common/middlewares/applicationMessageReply"
import type { MyContext } from "@/common/types/myContext"

describe("applications inbox PLN-015/016/017", () => {
  it("MSG-10 switches through cloned storage faults and fresh Bot instances", async (t) => {
    t.mock.method(console, "error", () => undefined)
    const storage = new CloningSessionStorage<SessionData>()
    await checkApplicationThreadSwitch(() => storage)
  })

  it("MSG-10 stops after showing B but before final write and restarts without A", async (t) => {
    t.mock.method(console, "error", () => undefined)
    t.mock.method(console, "warn", () => undefined)
    const storage = new CloningSessionStorage<SessionData>()
    await checkInterruptedThreadPrompt(() => storage)
  })

  for (const native of [true, false]) {
    for (const outcome of [
      "stored",
      "refused",
      "text_required",
      "incomplete",
      "transport",
    ] as const) {
      for (const telegramOutcome of ["success", "429", "5xx", "network"]) {
        it(`MSG-08 ${
          native ? "native" : "selected"
        } ${outcome}; Telegram ${telegramOutcome}`, async (t) => {
          const logs: unknown[][] = []
          t.mock.method(console, "error", (...args: unknown[]) =>
            logs.push(args)
          )
          const storage = new CloningSessionStorage<SessionData>()
          let writes = 0
          let now = 1000
          let sending = false
          let attempts = 0
          const h = applicationInboxHarness(storage, {
            dependencies: {
              now: () => now,
              listThreads: async (input) => inboxThreads(input.applicationId),
              receiveReply: async () => {
                writes++
                if (outcome === "transport")
                  throw new Error("PRIVATE_TEXT_AND_CONTACT")
                if (outcome === "incomplete") return { accepted: true }
                if (outcome === "text_required")
                  return { accepted: true, reason: "text_required" }
                return {
                  accepted: outcome === "stored",
                  stored: outcome === "stored",
                  applicationId: applicationA,
                }
              },
            },
            telegram: (call) => {
              if (!sending || call.method !== "sendMessage") return
              attempts++
              if (telegramOutcome === "network")
                throw new HttpError(
                  "PRIVATE_TEXT_AND_CONTACT",
                  new Error("Synthetic network failure")
                )
              if (telegramOutcome === "5xx")
                return {
                  ok: false,
                  error_code: 502,
                  description: "PRIVATE_TEXT_AND_CONTACT",
                }
              if (telegramOutcome === "429" && attempts === 1)
                return {
                  ok: false,
                  error_code: 429,
                  description: "Synthetic rate limit",
                  parameters: { retry_after: 0 },
                }
            },
          })
          if (!native) await h.select(applicationA)
          const before = h.calls.length
          now = 2000
          sending = true
          await h.send("Synthetic answer", 800, native)
          assert.equal(writes, 1)
          const texts = h.calls
            .slice(before)
            .filter((c) => c.method === "sendMessage")
            .map((c) => c.payload.text)
          const expected =
            outcome === "stored"
              ? BOT_TEXTS.APPLICATION_REPLY_RECEIVED
              : outcome === "refused"
              ? native
                ? undefined
                : BOT_TEXTS.APPLICATION_THREAD_UNAVAILABLE
              : outcome === "text_required"
              ? BOT_TEXTS.APPLICATION_REPLY_TEXT_ONLY
              : BOT_TEXTS.APPLICATION_REPLY_UNKNOWN
          assert.deepEqual(
            texts,
            expected
              ? Array(telegramOutcome === "429" ? 2 : 1).fill(expected)
              : []
          )
          assert.deepEqual(h.auth, native && outcome === "refused" ? [1] : [])
          const state = (await h.snapshot())?.applicationMessaging
          const retain = !native && !["stored", "refused"].includes(outcome)
          assert.equal(
            state?.selectedApplicationId,
            retain ? applicationA : undefined
          )
          assert.equal(state?.selectedAt, retain ? 1000 : undefined)
          assert.ok(!JSON.stringify(logs).includes("PRIVATE_TEXT_AND_CONTACT"))
          if (outcome === "incomplete" || outcome === "transport") {
            assert.match(
              JSON.stringify(h.calls.at(-1)?.payload.reply_markup),
              /appmsg:threads/
            )
          }
        })
      }
    }

    it(`MSG-08 ${
      native ? "native" : "selected"
    } preserves message IDs for duplicates and new messages`, async () => {
      const storage = new CloningSessionStorage<SessionData>()
      const received: number[] = []
      const h = applicationInboxHarness(storage, {
        dependencies: {
          listThreads: async (input) => inboxThreads(input.applicationId),
          receiveReply: async (input) => {
            received.push(input.telegramMessageId)
            assert.equal(input.applicationId, native ? undefined : applicationA)
            assert.equal(
              input.replyToTelegramMessageId,
              native ? 901 : undefined
            )
            return { accepted: true, stored: true, applicationId: applicationA }
          },
        },
      })
      for (const messageId of [700, 700, 701]) {
        if (!native) await h.select(applicationA)
        await h.send("Same synthetic text", messageId, native)
      }
      assert.deepEqual(received, [700, 700, 701])
      assert.equal(h.auth.length, 0)
    })
  }

  for (const action of ["list", "page", "same", "switch", "first"] as const) {
    for (const failure of ["read", "telegram", "hint"] as const) {
      it(`PLN-016 ${action} ${failure} stops once without changing expiry`, async (t) => {
        t.mock.method(console, "error", () => undefined)
        const storage = new CloningSessionStorage<SessionData>()
        let now = 1000
        let broken = false
        let reads = 0
        let writes = 0
        const h = applicationInboxHarness(storage, {
          dependencies: {
            now: () => now,
            listThreads: async (input) => {
              reads++
              if (broken && failure !== "telegram")
                throw new Error("read failed")
              return { ...inboxThreads(input.applicationId), hasMore: true }
            },
            receiveReply: async () => {
              writes++
              return { accepted: true, stored: true }
            },
          },
          telegram: (call) =>
            broken && failure !== "read" && call.method === "sendMessage"
              ? {
                  ok: false,
                  error_code: 502,
                  description: "Synthetic server failure",
                }
              : undefined,
        })
        if (action !== "first") await h.select(applicationA)
        const before = h.texts().length
        now = 2000
        broken = true
        if (action === "list" || action === "page")
          await h.list(action === "page" ? 1 : 0)
        else await h.select(action === "switch" ? applicationB : applicationA)
        assert.equal(reads, action === "first" ? 1 : 2)
        assert.equal(writes, 0)
        assert.equal(h.auth.length, 0)
        assert.equal(h.texts().length - before, 1)
        if (failure !== "telegram")
          assert.equal(h.texts().at(-1), BOT_TEXTS.APPLICATION_THREADS_FAILED)
        const selected = (await h.snapshot())?.applicationMessaging
        assert.equal(
          selected?.selectedApplicationId,
          ["switch", "first"].includes(action) ? undefined : applicationA
        )
        assert.equal(
          selected?.selectedAt,
          ["switch", "first"].includes(action) ? undefined : 1000
        )
      })
    }
  }

  it("native text_required keeps an existing selection and its original expiry", async () => {
    const h = applicationInboxHarness(
      new CloningSessionStorage<SessionData>(),
      {
        dependencies: {
          now: () => 1000,
          listThreads: async (input) => inboxThreads(input.applicationId),
          receiveReply: async () => ({
            accepted: true,
            reason: "text_required",
          }),
        },
      }
    )
    await h.select(applicationA)
    await h.send("Synthetic attachment placeholder", 500, true)
    assert.equal(
      (await h.snapshot())?.applicationMessaging?.selectedApplicationId,
      applicationA
    )
    assert.equal((await h.snapshot())?.applicationMessaging?.selectedAt, 1000)
    assert.equal(h.texts().at(-1), BOT_TEXTS.APPLICATION_REPLY_TEXT_ONLY)
  })

  it("does not pre-write on list, first selection or reopening the same thread", async () => {
    const data = new CloningSessionStorage<SessionData>()
    let writes = 0
    const h = applicationInboxHarness(
      {
        read: (k) => data.read(k),
        delete: (k) => data.delete(k),
        write(k, v) {
          writes++
          data.write(k, v)
        },
      },
      {
        dependencies: {
          listThreads: async (input) => inboxThreads(input.applicationId),
        },
      }
    )
    await h.list()
    assert.equal(writes, 1)
    await h.select(applicationA)
    assert.equal(writes, 2)
    await h.select(applicationA)
    assert.equal(writes, 3)
    await h.select(applicationB)
    assert.equal(writes, 5)
  })

  it("PLN-016 keeps empty/disabled lists distinct from unavailable selections", async () => {
    for (const enabled of [true, false]) {
      const data = new CloningSessionStorage<SessionData>()
      const h = applicationInboxHarness(data, {
        dependencies: {
          listThreads: async () => ({
            enabled,
            threads: [],
            page: 0,
            hasMore: false,
          }),
          receiveReply: async () => assert.fail("Reads must not write"),
        },
      })
      await h.list()
      await h.select(applicationA)
      assert.deepEqual(h.texts(), [
        BOT_TEXTS.APPLICATION_THREADS_EMPTY,
        BOT_TEXTS.APPLICATION_THREAD_UNAVAILABLE,
      ])
      assert.equal(
        (await h.snapshot())?.applicationMessaging?.selectedApplicationId,
        undefined
      )
      assert.equal(h.auth.length, 0)
    }
  })

  it("PLN-016 background availability failures are silent and normal auth continues", async () => {
    const h = applicationInboxHarness(
      new CloningSessionStorage<SessionData>(),
      {
        dependencies: {
          listThreads: async () => {
            throw new Error("Synthetic failed background read")
          },
          receiveReply: async () => assert.fail("No write"),
        },
      }
    )
    await h.send("/menu")
    assert.deepEqual(h.texts(), [])
    assert.equal(h.auth.length, 1)
  })

  it("PLN-016 pagination passes the page and displays both navigation buttons", async () => {
    const pages: Array<number | undefined> = []
    const h = applicationInboxHarness(
      new CloningSessionStorage<SessionData>(),
      {
        dependencies: {
          listThreads: async (input) => {
            pages.push(input.page)
            return { ...inboxThreads(), page: input.page ?? 0, hasMore: true }
          },
        },
      }
    )
    await h.list(1)
    const markup = JSON.stringify(h.calls.at(-1)?.payload.reply_markup)
    assert.match(markup, /appmsg:threads:0/)
    assert.match(markup, /appmsg:threads:2/)
    assert.deepEqual(pages, [1])
  })

  it("PLN-017 a failed switch hint is one attempt, and no B read or reply follows", async (t) => {
    t.mock.method(console, "error", () => undefined)
    const data = new CloningSessionStorage<SessionData>()
    data.write(key, {
      ...sessionInit(),
      applicationMessaging: {
        selectedApplicationId: applicationA,
        selectedAt: 1000,
      },
    })
    let writes = 0
    const h = applicationInboxHarness(
      {
        read: (k) => data.read(k),
        delete: (k) => data.delete(k),
        write() {
          writes++
          throw new Error("Synthetic storage refusal")
        },
      },
      {
        dependencies: {
          listThreads: async () => assert.fail("B must not be read"),
          receiveReply: async () => assert.fail("No response write"),
        },
        telegram: (call) =>
          call.method === "sendMessage"
            ? {
                ok: false,
                error_code: 502,
                description: "Synthetic refusal",
              }
            : undefined,
      }
    )
    await assert.rejects(h.select(applicationB)) // The normal final write also fails.
    assert.equal(writes, 2)
    assert.deepEqual(h.texts(), [BOT_TEXTS.APPLICATION_THREAD_SWITCH_UNKNOWN])
    assert.equal(
      data.read(key)?.applicationMessaging?.selectedApplicationId,
      applicationA
    )
    assert.equal(h.auth.length, 0)
  })

  it("fails closed without the injected persistence operation", async () => {
    let reads = 0
    const texts: string[] = []
    const middleware = createApplicationMessageReplyMiddleware({
      listThreads: async () => {
        reads++
        return inboxThreads()
      },
    })
    const ctx = {
      chat: { id: 201, type: "private" },
      from: { id: 101, is_bot: false },
      api: {},
      callbackQuery: { data: applicationReplyCallback(applicationB) },
      session: {
        ...sessionInit(),
        applicationMessaging: {
          selectedApplicationId: applicationA,
          selectedAt: 1000,
        },
      },
      answerCallbackQuery: async () => true,
      reply: async (text: string) => {
        texts.push(text)
      },
    } as unknown as MyContext
    await middleware(ctx, async () => assert.fail("must consume"))
    assert.equal(reads, 0)
    assert.deepEqual(texts, [BOT_TEXTS.APPLICATION_THREAD_SWITCH_UNKNOWN])
  })

  for (const stage of ["reset", "read", "prompt", "reply", "ack"] as const) {
    it(`watchdog: no new actions after release during ${stage}`, async (t) => {
      t.mock.method(console, "error", () => undefined)
      t.mock.method(console, "warn", () => undefined)
      const data = new CloningSessionStorage<SessionData>()
      data.write(key, {
        ...sessionInit(),
        applicationMessaging: {
          selectedApplicationId: applicationA,
          selectedAt: Date.now(),
        },
      })
      let release!: () => void
      const stalled = new Promise<void>((r) => {
        release = r
      })
      let writes = 0
      let reads = 0
      let replies = 0
      const h = applicationInboxHarness(
        {
          read: (k) => data.read(k),
          delete: (k) => data.delete(k),
          async write(k, v) {
            writes++
            data.write(k, v)
            if (stage === "reset") await stalled
          },
        },
        {
          updateTimeoutMs: 25,
          dependencies: {
            listThreads: async (input) => {
              reads++
              if (stage === "read") await stalled
              return inboxThreads(input.applicationId)
            },
            receiveReply: async () => {
              replies++
              await stalled
              return { accepted: true, stored: true }
            },
          },
          telegram: async (call) => {
            if (
              (stage === "prompt" && call.method === "sendMessage") ||
              (stage === "ack" && call.method === "answerCallbackQuery")
            )
              await stalled
            return undefined
          },
        }
      )
      // A referenced timer keeps Node alive while the watchdog's timer is unref'd.
      await Promise.all([
        stage === "reply" ? h.send("answer") : h.select(applicationB),
        delay(40),
      ])
      const before = { writes, reads, replies, sends: h.calls.length }
      const next = applicationInboxHarness(data, {
        dependencies: {
          listThreads: async (input) => inboxThreads(input.applicationId),
        },
      })
      await next.select(applicationB)
      const saved = structuredClone(data.read(key))
      release()
      await delay(15)
      assert.deepEqual(
        { writes, reads, replies, sends: h.calls.length },
        before
      )
      assert.deepEqual(data.read(key), saved)
      assert.equal(h.auth.length, 0)
    })
  }

  it("429 recovers the list, callback, every history chunk and prompt before activating B", async () => {
    const storage = new CloningSessionStorage<SessionData>()
    storage.write(key, {
      ...sessionInit(),
      applicationMessaging: {
        selectedApplicationId: applicationA,
        selectedAt: 1000,
      },
    })
    const thread = {
      ...inboxThread(applicationB),
      initialMessage: "x".repeat(8000),
    }
    const chunks = formatApplicationThreadTranscript(thread)
    assert.ok(chunks.length > 1)
    const attempts = new Map<string, number>()
    const delivered: string[] = []
    let reads = 0
    const h = applicationInboxHarness(storage, {
      dependencies: {
        now: () => 2000,
        listThreads: async (input) => {
          reads++
          if (input.applicationId)
            assert.equal(
              storage.read(key)?.applicationMessaging?.selectedApplicationId,
              undefined
            )
          return { ...inboxThreads(), threads: [thread] }
        },
        receiveReply: async () => assert.fail("Viewing must not write replies"),
      },
      telegram: (call) => {
        const id = JSON.stringify(call)
        const count = (attempts.get(id) ?? 0) + 1
        attempts.set(id, count)
        if (
          call.method === "sendMessage" &&
          call.payload.text !== BOT_TEXTS.APPLICATION_THREADS_TITLE
        )
          assert.equal(
            storage.read(key)?.applicationMessaging?.selectedApplicationId,
            undefined
          )
        if (count === 1)
          return {
            ok: false,
            error_code: 429,
            description: "Synthetic rate limit",
            parameters: { retry_after: 0 },
          }
        if (call.method === "sendMessage")
          delivered.push(String(call.payload.text))
      },
    })
    await h.list()
    await h.select(applicationB)
    assert.deepEqual(delivered, [
      BOT_TEXTS.APPLICATION_THREADS_TITLE,
      ...chunks,
      BOT_TEXTS.APPLICATION_REPLY_PROMPT,
    ])
    assert.ok([...attempts.values()].every((count) => count === 2))
    assert.equal(reads, 2)
    assert.equal(h.auth.length, 0)
    assert.equal(
      (await h.snapshot())?.applicationMessaging?.selectedApplicationId,
      applicationB
    )
    assert.equal((await h.snapshot())?.applicationMessaging?.selectedAt, 2000)
  })

  for (const retryAfter of [
    0,
    AUTO_RETRY_OPTIONS.maxDelaySeconds + 1,
    undefined,
  ]) {
    it(`429 remains bounded for retry_after=${retryAfter} without a fallback or selection`, async (t) => {
      t.mock.method(console, "error", () => undefined)
      const h = applicationInboxHarness(
        new CloningSessionStorage<SessionData>(),
        {
          dependencies: {
            listThreads: async () => inboxThreads(applicationA),
            receiveReply: async () => assert.fail("No reply write"),
          },
          telegram: (call) =>
            call.method === "sendMessage"
              ? {
                  ok: false,
                  error_code: 429,
                  description: "Synthetic rate limit",
                  ...(retryAfter === undefined
                    ? {}
                    : { parameters: { retry_after: retryAfter } }),
                }
              : undefined,
        }
      )
      await h.select(applicationA)
      assert.deepEqual(
        h.texts(),
        Array(
          retryAfter === 0 ? AUTO_RETRY_OPTIONS.maxRetryAttempts + 1 : 1
        ).fill(BOT_TEXTS.APPLICATION_REPLY_PROMPT)
      )
      assert.equal(
        (await h.snapshot())?.applicationMessaging?.selectedApplicationId,
        undefined
      )
      assert.equal(h.auth.length, 0)
    })
  }

  for (const failure of ["5xx", "network"]) {
    for (const failedPart of [0, 1, 3]) {
      it(`stops at history/prompt part ${failedPart} on ${failure}, without retry or activating B`, async (t) => {
        t.mock.method(console, "error", () => undefined)
        const storage = new CloningSessionStorage<SessionData>()
        storage.write(key, {
          ...sessionInit(),
          applicationMessaging: {
            selectedApplicationId: applicationA,
            selectedAt: 1000,
          },
        })
        const thread = {
          ...inboxThread(applicationB),
          initialMessage: "x".repeat(8000),
        }
        const chunks = formatApplicationThreadTranscript(thread)
        assert.equal(chunks.length, 3)
        let part = 0
        const h = applicationInboxHarness(storage, {
          dependencies: {
            listThreads: async () => ({ ...inboxThreads(), threads: [thread] }),
            receiveReply: async () => assert.fail("No reply write"),
          },
          telegram: (call) => {
            if (call.method !== "sendMessage" || part++ !== failedPart) return
            if (failure === "network")
              throw new HttpError(
                "Synthetic network failure",
                new Error("timeout")
              )
            return {
              ok: false,
              error_code: 502,
              description: "Synthetic server failure",
            }
          },
        })
        await h.select(applicationB)
        assert.deepEqual(
          h.texts(),
          [...chunks, BOT_TEXTS.APPLICATION_REPLY_PROMPT].slice(
            0,
            failedPart + 1
          )
        )
        assert.equal(
          (await h.snapshot())?.applicationMessaging?.selectedApplicationId,
          undefined
        )
        assert.equal(
          (await h.snapshot())?.applicationMessaging?.selectedAt,
          undefined
        )
        assert.equal(h.auth.length, 0)
      })
    }
  }

  for (const stage of ["ack", "history", "prompt", "result"]) {
    for (const timing of ["waiting", "late"]) {
      it(`watchdog stops 429 retry at ${stage}, ${timing} response`, async (t) => {
        t.mock.method(console, "error", () => undefined)
        t.mock.method(console, "warn", () => undefined)
        const storage = new CloningSessionStorage<SessionData>()
        let resume!: () => void
        const stalled = new Promise<void>((resolve) => {
          resume = resolve
        })
        let reads = 0
        let writes = 0
        const h = applicationInboxHarness(storage, {
          updateTimeoutMs: 25,
          dependencies: {
            listThreads: async () => {
              reads++
              return {
                ...inboxThreads(),
                threads: [
                  { ...inboxThread(), initialMessage: "Synthetic history" },
                ],
              }
            },
            receiveReply: async () => {
              writes++
              return {
                accepted: true,
                stored: true,
                applicationId: applicationA,
              }
            },
          },
          telegram: async (call) => {
            const target =
              stage === "ack"
                ? call.method === "answerCallbackQuery"
                : call.method === "sendMessage" &&
                  (stage === "history"
                    ? String(call.payload.text).includes("Synthetic history")
                    : call.payload.text ===
                      (stage === "prompt"
                        ? BOT_TEXTS.APPLICATION_REPLY_PROMPT
                        : BOT_TEXTS.APPLICATION_REPLY_RECEIVED))
            if (!target) return
            if (timing === "late") await stalled
            return {
              ok: false,
              error_code: 429,
              description: "Synthetic rate limit",
              parameters: { retry_after: timing === "waiting" ? 1 : 0 },
            }
          },
        })
        await Promise.all([
          stage === "result"
            ? h.send("Synthetic reply", 900, true)
            : h.select(applicationA),
          delay(40),
        ])
        const before = h.calls.length
        resume()
        // Wait beyond retry_after to detect any retry that escaped cancellation.
        await delay(timing === "waiting" ? 1100 : 30)
        assert.equal(h.calls.length, before)
        assert.equal(reads, stage === "ack" || stage === "result" ? 0 : 1)
        assert.equal(writes, stage === "result" ? 1 : 0)
        assert.equal(
          await h.snapshot(),
          undefined,
          "Released updates cannot save their session"
        )
        assert.equal(h.auth.length, 0)
      })
    }
  }
})
