import assert from "node:assert/strict"
import { setTimeout as delay } from "node:timers/promises"
import type { StorageAdapter } from "grammy"
import { createDomBot } from "@/createDomBot"
import { SessionData } from "@/common/types/sessionData"
import { createApplicationMessageReplyMiddleware } from "@/common/middlewares/applicationMessageReply"
import {
  applicationReplyCallback,
  applicationThreadsCallback,
} from "@/common/utils/applicationMessaging"
import { botInfo, key } from "./menuRecovery"
import { callbackUpdate, messageUpdate, TelegramApiCall } from "./telegram"

export const applicationA = "507f1f77bcf86cd799439031"
export const applicationB = "507f1f77bcf86cd799439032"
export const inboxThread = (applicationId = applicationA) => ({
  applicationId,
  formType: "general",
  createdAt: "2026-10-28T08:00:00.000Z",
  lastMessageAt: "2026-10-28T09:00:00.000Z",
})
export const inboxThreads = (applicationId?: string) => ({
  enabled: true,
  threads: (applicationId ? [applicationId] : [applicationA, applicationB]).map(
    inboxThread
  ),
  page: 0,
  hasMore: false,
})

type Dependencies = Parameters<
  typeof createApplicationMessageReplyMiddleware
>[0]
export type TelegramResponse = {
  ok: boolean
  result?: unknown
  error_code?: number
  description?: string
  parameters?: { retry_after: number }
}

// Normal production middleware and real autoRetry. Only the Telegram
// transport is substituted, below transformers, so retries are observable.
// Omit dependencies to exercise the actual BOT HTTP client against a local API.
// Never imports bootstrap, starts polling, opens a socket or authenticates DOM users.
export function applicationInboxHarness(
  storage: StorageAdapter<SessionData>,
  options: {
    dependencies?: Dependencies
    telegram?: (
      call: TelegramApiCall
    ) => Promise<TelegramResponse | undefined> | TelegramResponse | undefined
    updateTimeoutMs?: number
    identity?: { userId: number; chatId: number }
    replyToTelegramMessageId?: number
  } = {}
) {
  const calls: TelegramApiCall[] = []
  const auth: number[] = []
  const userId = options.identity?.userId ?? 101
  const chatId = options.identity?.chatId ?? 201
  const from = { id: userId, is_bot: false, first_name: "Synthetic applicant" }
  const chat = {
    id: chatId,
    type: "private",
    first_name: "Synthetic applicant",
  }
  const bot = createDomBot({
    token: "123:synthetic-test-token",
    botConfig: { botInfo },
    telegramTransport: async (_prev, method, payload) => {
      const call = { method, payload: payload as Record<string, unknown> }
      calls.push(call)
      const result = await options.telegram?.(call)
      return (result ?? {
        ok: true,
        result:
          method === "sendMessage"
            ? {
                message_id: 1000 + calls.length,
                date: 1780000000,
                chat,
                text: call.payload.text,
              }
            : true,
      }) as never
    },
    sessionStorage: storage,
    updateTimeoutMs: options.updateTimeoutMs,
    telegramLinkMiddleware: async (_ctx, next) => next(),
    applicationReplyMiddleware: createApplicationMessageReplyMiddleware(
      options.dependencies
    ),
    authMiddleware: async (ctx) => {
      auth.push(ctx.update.update_id)
    },
  })
  let id = 0
  return {
    bot,
    calls,
    auth,
    key: `${userId}/${chatId}`,
    texts: () =>
      calls
        .filter((c) => c.method === "sendMessage")
        .map((c) => String(c.payload.text)),
    select: (applicationId: string) =>
      bot.handleUpdate(
        callbackUpdate(applicationReplyCallback(applicationId), {
          updateId: ++id,
          from,
          chat,
        })
      ),
    list: (page = 0) =>
      bot.handleUpdate(
        callbackUpdate(applicationThreadsCallback(page), {
          updateId: ++id,
          from,
          chat,
        })
      ),
    send: (text: string, messageId?: number, native = false) =>
      bot.handleUpdate(
        messageUpdate(text, {
          updateId: ++id,
          from,
          chat,
          message: {
            message_id: messageId ?? id,
            ...(native
              ? {
                  reply_to_message: {
                    message_id: options.replyToTelegramMessageId ?? 901,
                    from: botInfo,
                    chat,
                    reply_markup: {
                      inline_keyboard: [
                        [
                          {
                            text: "Ответить",
                            callback_data:
                              applicationReplyCallback(applicationA),
                          },
                        ],
                      ],
                    },
                  },
                }
              : {}),
          },
        })
      ),
    snapshot: () => storage.read(`${userId}/${chatId}`),
  }
}

// The same fault matrix runs against independent cloned snapshots and actual
// Mongo adapter instances. Reads used as evidence bypass the fault wrapper.
export async function checkApplicationThreadSwitch(
  open: () => StorageAdapter<SessionData>
) {
  for (const mode of [
    "ok",
    "reset-before",
    "reset-after",
    "final-before",
    "final-after",
    "read",
    "history",
    "prompt",
  ] as const) {
    const control = open()
    await control.delete(key)
    const received: string[] = []
    let reads = 0
    let switching = false
    const deps = {
      now: () => 1000,
      listThreads: async ({ applicationId }: { applicationId?: string }) => {
        reads++
        if (switching && mode === "read") throw new Error("read unavailable")
        if (switching)
          assert.equal(
            (await open().read(key))?.applicationMessaging
              ?.selectedApplicationId,
            undefined
          )
        return {
          ...inboxThreads(applicationId),
          threads: [
            {
              ...inboxThread(applicationId),
              initialMessage: "Synthetic history",
            },
          ],
        }
      },
      receiveReply: async (input: { applicationId?: string }) => {
        received.push(input.applicationId!)
        return {
          accepted: true,
          stored: true,
          applicationId: input.applicationId,
        }
      },
    }
    const first = applicationInboxHarness(open(), { dependencies: deps })
    await first.select(applicationA)
    const before = (await control.read(key))!
    assert.equal(
      before.applicationMessaging?.selectedApplicationId,
      applicationA
    )
    let writes = 0
    const backing = open()
    const fault: StorageAdapter<SessionData> = {
      read: (k) => backing.read(k),
      delete: (k) => backing.delete(k),
      async write(k, value) {
        const phase = ++writes === 1 ? "reset" : "final"
        if (mode === `${phase}-before`) throw new Error(mode)
        await backing.write(k, value)
        if (mode === `${phase}-after`) throw new Error(mode)
      },
    }
    const second = applicationInboxHarness(fault, {
      dependencies: deps,
      telegram(call) {
        if (
          call.method === "sendMessage" &&
          ((mode === "history" &&
            String(call.payload.text).includes("Synthetic history")) ||
            (mode === "prompt" &&
              String(call.payload.text).startsWith("Напишите ответ")))
        )
          throw new Error("Synthetic Telegram failure")
        return undefined
      },
    })
    switching = true
    const change = second.select(applicationB)
    if (mode.startsWith("final")) await assert.rejects(change)
    else await change
    const saved = (await open().read(key))!
    assert.deepEqual(
      { ...saved, applicationMessaging: undefined },
      { ...before, applicationMessaging: undefined }
    )
    if (mode.startsWith("reset")) {
      assert.equal(reads, 1, mode)
      assert.equal(second.texts().length, 1)
      assert.match(second.texts()[0], /Не удалось подтвердить смену/)
    } else {
      assert.equal(reads, 2, mode)
      assert.equal(
        saved.applicationMessaging?.selectedApplicationId,
        mode === "ok" || mode === "final-after" ? applicationB : undefined,
        mode
      )
    }
    // Recreate both Bot and adapter before sending within A's original TTL.
    switching = false
    const restarted = applicationInboxHarness(open(), { dependencies: deps })
    await restarted.send("Synthetic reply", 777)
    assert.deepEqual(
      received,
      mode === "ok" || mode === "final-after" ? [applicationB] : [],
      mode
    )
    assert.ok(!received.includes(applicationA), mode)
  }
}

export async function checkInterruptedThreadPrompt(
  open: () => StorageAdapter<SessionData>
) {
  const control = open()
  await control.delete(key)
  const received: string[] = []
  const dependencies = {
    listThreads: async (input: { applicationId?: string }) =>
      inboxThreads(input.applicationId),
    receiveReply: async (input: { applicationId?: string }) => {
      received.push(input.applicationId!)
      return { accepted: true, stored: true }
    },
  }
  await applicationInboxHarness(open(), { dependencies }).select(applicationA)
  let resume!: () => void
  const stopped = new Promise<void>((resolve) => {
    resume = resolve
  })
  let writes = 0
  const adapter = open()
  const interrupted = applicationInboxHarness(
    {
      read: (k) => adapter.read(k),
      delete: (k) => adapter.delete(k),
      write(k, v) {
        writes++
        return adapter.write(k, v)
      },
    },
    {
      dependencies,
      updateTimeoutMs: 100,
      telegram: async (call) => {
        // Telegram has accepted/displayed B's prompt, but the process cannot
        // finish its handler and final session write before the watchdog.
        if (call.method === "sendMessage") await stopped
        return undefined
      },
    }
  )
  await Promise.all([interrupted.select(applicationB), delay(150)])
  assert.equal(interrupted.texts().length, 1)
  assert.equal(
    (await control.read(key))?.applicationMessaging?.selectedApplicationId,
    undefined
  )
  const fresh = applicationInboxHarness(open(), { dependencies })
  await fresh.send("Synthetic text after restart", 10001)
  assert.deepEqual(received, [])
  assert.equal(fresh.auth.length, 1)
  await fresh.select(applicationB)
  const current = await control.read(key)
  resume()
  await delay(20)
  assert.equal(
    writes,
    1,
    "The released handler cannot start a final session write"
  )
  assert.deepEqual(await control.read(key), current)
  await fresh.send("Synthetic selected B", 10002)
  assert.deepEqual(received, [applicationB])
}
