import assert from "node:assert/strict"
import type { StorageAdapter } from "grammy"
import type { Update } from "grammy/types"
import { createDomBot, CreateDomBotOptions } from "@/createDomBot"
import { createApplicationMessageReplyMiddleware } from "@/common/middlewares/applicationMessageReply"
import { ROLES } from "@/common/enums/roles"
import { BOT_TEXTS } from "@/common/enums/botTexts"
import { SessionData } from "@/common/types/sessionData"
import { makeUser } from "./fixtures"
import {
  installTelegramApiRecorder,
  messageUpdate,
  TelegramApiCall,
} from "./telegram"

export const botInfo = {
  id: 123,
  is_bot: true as const,
  first_name: "DOM",
  username: "dom_test_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
}
export const key = "101/201"
export const noThreads = { enabled: true, threads: [], page: 0, hasMore: false }

export function recoveryBot(
  sessionStorage: StorageAdapter<SessionData>,
  options: Partial<CreateDomBotOptions> = {},
  fail?: (call: TelegramApiCall) => Error | undefined
) {
  const auth: Update[] = []
  const bot = createDomBot({
    token: "123:test",
    botConfig: { botInfo },
    sessionStorage,
    conversationVersion: 24,
    applicationReplyMiddleware: createApplicationMessageReplyMiddleware({
      listThreads: async () => noThreads,
    }),
    authMiddleware: async (ctx, next) => {
      auth.push(ctx.update)
      ctx.session.user = makeUser({ roles: [ROLES.USER, ROLES.ADMIN] })
      ctx.session.token = "test"
      await next()
    },
    ...options,
  })
  const telegram = installTelegramApiRecorder(bot, { fail })
  const texts = () =>
    telegram.byMethod("sendMessage").map((c) => c.payload.text)
  const send = (
    text: string,
    updateId: number,
    message?: Record<string, unknown>
  ) => bot.handleUpdate(messageUpdate(text, { updateId, message }))
  return { bot, auth, telegram, texts, send }
}

export function foreignUpdate(
  id: number,
  caption: boolean,
  edit: boolean,
  marked: boolean,
  extra = " argument"
): Update {
  const command = "/Example@OtherBot"
  const text = command + extra
  const msg = messageUpdate(text, { updateId: id }).message!
  const entities = marked
    ? [{ type: "bot_command" as const, offset: 0, length: command.length }]
    : undefined
  if (caption) {
    delete msg.text
    delete msg.entities
    Object.assign(msg, { photo: [], caption: text, caption_entities: entities })
  } else msg.entities = entities
  return edit
    ? ({
        update_id: id + 1,
        edited_message: { ...msg, edit_date: msg.date + 1 },
      } as Update)
    : { update_id: id, message: msg }
}

// Keep control reads outside the recorder. The trace never contains session data.
export function traceStorage(storage: StorageAdapter<SessionData>) {
  const operations: string[] = []
  const kind = (k: string) =>
    k.startsWith("password-input/") ? "receipt" : "session"
  const adapter: StorageAdapter<SessionData> = {
    read(k) {
      operations.push("read " + kind(k))
      return storage.read(k)
    },
    write(k, v) {
      operations.push("write " + kind(k))
      return storage.write(k, v)
    },
    delete(k) {
      operations.push("delete " + kind(k))
      return storage.delete(k)
    },
  }
  return { operations, adapter }
}

export async function checkIgnoredUpdates(
  open: () => StorageAdapter<SessionData>
) {
  let id = 50
  for (const marked of [true, false]) {
    for (const mode of [
      "command",
      "caption",
      "edit",
      "edited caption",
      "bot",
    ]) {
      const data = open()
      await data.delete(key)
      const event = () =>
        mode === "bot"
          ? messageUpdate("/menu", {
              updateId: ++id,
              from: { id: 101, first_name: "Bot", is_bot: true },
            })
          : foreignUpdate(
              ++id,
              mode.includes("caption"),
              mode.includes("edit"),
              marked,
              ""
            )
      for (const history of [false, true]) {
        const before = await data.read(key)
        const { operations, adapter } = traceStorage(open())
        const ignored = recoveryBot(adapter, {
          conversationVersion: history ? 24 : 22,
        })
        await ignored.bot.handleUpdate(event())
        assert.deepEqual(
          operations.filter((op) => op.endsWith("session")),
          ["read session"]
        )
        assert.ok(!operations.includes("write receipt"))
        assert.deepEqual(await data.read(key), before)
        assert.equal(ignored.auth.length, 0)
        assert.equal(ignored.telegram.calls.length, 0)
        const dom = recoveryBot(open(), {
          conversationVersion: history ? 24 : 23,
        })
        await dom.send("/menu@DOM_Test_Bot", ++id)
        assert.deepEqual(
          dom.texts(),
          history
            ? [BOT_TEXTS.RECOVERY_RELEASE_INTERRUPTED, "Основное меню:"]
            : ["Основное меню:"]
        )
        assert.equal(
          (await data.read(key))?.interactionState?.conversationVersion,
          history ? 24 : 23
        )
        await dom.send("Заявки", ++id)
        assert.equal(dom.texts().at(-1), "Заявки:")
      }
    }
  }
  const data = open()
  await data.delete(key)
  const { operations, adapter } = traceStorage(open())
  const danger = recoveryBot(adapter)
  await danger.send("/Example@OtherBot", ++id, {
    reply_to_message: {
      from: botInfo,
      message_id: 3,
      text: "Введите временный пароль.",
    },
  })
  assert.deepEqual(
    operations.filter((op) => op.endsWith("session")),
    ["read session"]
  )
  assert.equal(operations.filter((op) => op === "write receipt").length, 1)
  assert.equal(await data.read(key), undefined)
  assert.ok(await data.read("password-input/201/" + id))
  assert.deepEqual(
    danger.telegram.calls.map((c) => c.method),
    ["deleteMessage"]
  )
  assert.equal(danger.auth.length, 0)
}
