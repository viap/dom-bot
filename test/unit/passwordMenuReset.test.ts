import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { it } from "node:test"
import { GrammyError } from "grammy"
import { sessionInit } from "@/createDomBot"
import { BOT_TEXTS } from "@/common/enums/botTexts"
import { ROLES } from "@/common/enums/roles"
import { SessionData } from "@/common/types/sessionData"
import { MANUAL_COMMAND_UNAVAILABLE_TEXT } from "@/common/utils/manualCommand"
import { CONVERSATION_TERMS_TEXTS as terms } from "@/conversations/enums/conversationTermsTexts"
import { CloningSessionStorage } from "../helpers/cloningSessionStorage"
import {
  botInfo,
  foreignUpdate,
  key,
  recoveryBot,
  traceStorage,
} from "../helpers/menuRecovery"
import { makeUser } from "../helpers/fixtures"
import { callbackUpdate, messageUpdate } from "../helpers/telegram"

function blocked(extra: Partial<SessionData> = {}) {
  const storage = new CloningSessionStorage<SessionData>()
  storage.write(key, {
    ...sessionInit(24),
    awaitingPasswordMenuReset: true,
    ...extra,
  })
  return storage
}

function assertCleared(session: SessionData) {
  assert.ok(!Object.hasOwn(session, "passwordResetScreen"))
  assert.ok(!Object.hasOwn(session, "awaitingPasswordMenuReset"))
  assert.ok(!session.interactionState?.pendingRecovery)
}

it("isolates only ambiguous legacy histories, retaining a pending reason", async () => {
  for (const version of [
    20,
    21,
    undefined,
    null,
    "24",
    22.5,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    for (const marker of ["select_menu_item", "Установить пароль", undefined]) {
      const storage = new CloningSessionStorage<SessionData>()
      storage.write(key, {
        ...sessionInit(),
        interactionState: { conversationVersion: version as number },
        user: makeUser({
          roles: [marker === "select_menu_item" ? ROLES.ADMIN : ROLES.EDITOR],
        }),
        ...(marker && { conversation: { [marker]: [] } }),
      })
      const first = recoveryBot(storage)
      await first.send("Заявки", 1)
      assert.deepEqual(
        first.texts(),
        marker
          ? ["Основное меню:"]
          : [BOT_TEXTS.RECOVERY_RELEASE, "Основное меню:"]
      )
      assert.equal(Boolean(storage.read("password-input/201/1")), !!marker)
      assert.equal(
        storage.read(key)?.passwordResetScreen,
        marker ? "menu" : undefined
      )
      const second = recoveryBot(storage)
      await second.send("Заявки", 2)
      assert.deepEqual(second.texts(), ["Заявки:"])
      assertCleared(storage.read(key)!)
    }
  }
  const storage = blocked()
  storage.write(
    key,
    Object.assign(sessionInit(20), {
      conversation: { old: "Установить пароль" },
      interactionState: {
        conversationVersion: 20,
        pendingRecovery: {
          reason: "stuck" as const,
          interruptedConversation: true,
        },
      },
    })
  )
  const first = recoveryBot(storage)
  await first.send("old", 1)
  assert.deepEqual(first.texts(), [BOT_TEXTS.RECOVERY_STUCK, "Основное меню:"])
  assert.equal(storage.read(key)?.passwordResetScreen, "menu")
})

it("uses one clean human update for old text and callbacks, never fresh input or the old deep link", async () => {
  const secret = randomUUID()
  for (const callback of [false, true]) {
    const storage = blocked({
      applicationMessaging: {
        selectedApplicationId: "old",
        selectedAt: Date.now(),
      },
      menuDeepLink: { requestCard: { requestId: secret, revision: 1 } },
    })
    const { adapter, operations } = traceStorage(storage)
    const first = recoveryBot(adapter, {}, (c) =>
      ["deleteMessage", "answerCallbackQuery"].includes(c.method)
        ? new Error("rejected")
        : undefined
    )
    const event = callback
      ? callbackUpdate(secret, { updateId: 7, messageId: 8 })
      : messageUpdate(secret, {
          updateId: 7,
          message: {
            caption: secret,
            reply_to_message: { message_id: 4, text: secret },
          },
        })
    if (event.callback_query)
      Object.assign(event.callback_query.message!, {
        from: botInfo,
        text: secret,
        caption: secret,
      })
    await first.bot.handleUpdate(event)
    assert.deepEqual(first.texts(), ["Основное меню:"])
    assert.equal(
      first.telegram.byMethod("answerCallbackQuery").length,
      Number(callback)
    )
    assert.equal(
      first.telegram.byMethod("deleteMessage").length,
      Number(!callback)
    )
    assert.equal(operations.filter((op) => op === "write session").length, 1)
    assert.equal(first.auth.length, 1)
    const update = first.auth[0]
    assert.equal(update.update_id, 7)
    assert.equal(update.message?.message_id, callback ? 8 : 7)
    assert.equal(update.message?.text, "/menu")
    assert.deepEqual(update.message?.from, {
      id: 101,
      first_name: "Test",
      last_name: "User",
      username: "test_user",
      is_bot: false,
    })
    assert.deepEqual(update.message?.entities, [
      { type: "bot_command", offset: 0, length: 5 },
    ])
    assert.equal(
      storage.read(key)?.applicationMessaging?.selectedApplicationId,
      undefined
    )
    const shown = storage.read(key)
    assert.equal(shown?.passwordResetScreen, "menu")
    await first.bot.handleUpdate(event)
    const second = recoveryBot(storage)
    await second.send(secret, 9)
    await second.send("Мои переписки", 10)
    await second.send("Мои клиенты", 11)
    await second.send("Заявки", 12, { reply_to_message: { message_id: 4 } })
    await second.send("Заявки", 13, { forward_origin: { type: "user" } })
    assert.deepEqual(storage.read(key), shown)
    assert.equal(second.auth.length, 0)
    assert.deepEqual(second.texts(), [])
    assert.equal(
      JSON.stringify([
        shown,
        first.auth,
        second.telegram.calls,
        first.telegram.calls,
      ]).includes(secret),
      false
    )
    await second.send("Заявки", 14)
    assert.deepEqual(second.texts(), ["Заявки:"])
    assertCleared(storage.read(key)!)
  }
})

it("acknowledges inaccessible callbacks without touching a session", async () => {
  const storage = blocked()
  for (const missing of [true, false]) {
    const { adapter, operations } = traceStorage(storage)
    const b = recoveryBot(adapter)
    const event = callbackUpdate("old")
    if (missing) delete event.callback_query!.message
    else event.callback_query!.message!.date = 0
    await b.bot.handleUpdate(event)
    assert.deepEqual(
      b.telegram.calls.map((c) => c.method),
      ["answerCallbackQuery"]
    )
    assert.equal(b.auth.length, 0)
    assert.deepEqual(operations, missing ? [] : ["read session"])
  }
})

it("acknowledges a zero-date callback without a session key", async () => {
  for (const field of ["from", "chat"]) {
    const { adapter, operations } = traceStorage(blocked())
    const b = recoveryBot(adapter)
    const event = callbackUpdate("old")
    const callback = event.callback_query!
    callback.message!.date = 0
    Reflect.deleteProperty(
      field === "from" ? callback : callback.message!,
      field
    )
    await b.bot.handleUpdate(event)
    assert.deepEqual(operations, [])
    assert.equal(b.auth.length, 0)
    assert.deepEqual(
      b.telegram.calls.map((call) => call.method),
      ["answerCallbackQuery"]
    )
  }
})

it("checks legacy history just once for an inaccessible callback", async () => {
  const { adapter, operations } = traceStorage(blocked())
  const read = adapter.read
  let checks = 0
  adapter.read = (k) => {
    read(k)
    return {
      ...sessionInit(20),
      conversation: {
        toJSON() {
          checks++
          return { old: "Установить пароль" }
        },
      },
    }
  }
  const b = recoveryBot(adapter)
  const event = callbackUpdate("old")
  event.callback_query!.message!.date = 0
  await b.bot.handleUpdate(event)
  assert.equal(checks, 1)
  assert.deepEqual(operations, ["read session"])
  assert.deepEqual(
    b.telegram.calls.map((call) => call.method),
    ["answerCallbackQuery"]
  )
})

it("routes inaccessible callbacks normally and persists their session", async () => {
  const storage = new CloningSessionStorage<SessionData>()
  await recoveryBot(storage).send("/menu", 1)
  const { adapter, operations } = traceStorage(storage)
  const b = recoveryBot(adapter)
  const event = callbackUpdate(JSON.stringify({ command: "menu" }), {
    updateId: 2,
  })
  event.callback_query!.message!.date = 0
  await b.bot.handleUpdate(event)
  assert.equal(b.auth.length, 1)
  assert.deepEqual(b.texts(), ["Основное меню:"])
  assert.equal(b.telegram.byMethod("answerCallbackQuery").length, 1)
  assert.deepEqual(operations, ["read session", "write session"])
  assert.ok(storage.read(key)?.token)
})

it("keeps inaccessible invitation and legacy-password callbacks read-only", async () => {
  for (const extra of [
    {
      passwordInvitation: {
        id: "invitation",
        stage: "login" as const,
        chat: 201,
        sender: 101,
        actor: "user-1",
        target: "target",
        expectedLogin: null,
        expectedCredentialVersion: 0,
        expires: Date.now() + 60000,
        messageId: 50,
      },
    },
    {
      interactionState: { conversationVersion: 20 },
      conversation: { old: "Установить пароль" },
    },
  ]) {
    const storage = new CloningSessionStorage<SessionData>()
    const before = { ...sessionInit(24), ...extra }
    storage.write(key, before)
    const { adapter, operations } = traceStorage(storage)
    const b = recoveryBot(adapter)
    const event = callbackUpdate("old")
    event.callback_query!.message!.date = 0
    await b.bot.handleUpdate(event)
    assert.equal(b.auth.length, 0)
    assert.deepEqual(
      b.telegram.calls.map((c) => c.method),
      ["answerCallbackQuery"]
    )
    assert.deepEqual(operations, ["read session"])
    assert.deepEqual(storage.read(key), before)
  }
})

it("accepts only displayed terms answers and keeps explicit /terms distinct", async () => {
  for (const answer of [terms.YES, terms.NO]) {
    for (const explicit of [true, false]) {
      const storage = blocked({ hasTermsAgreement: false })
      const b = recoveryBot(storage)
      await b.send(explicit ? "/terms" : "Заявки", 1)
      assert.deepEqual(b.texts(), [terms.DESCRIPTION])
      assert.equal(
        storage.read(key)?.passwordResetScreen,
        explicit ? undefined : "terms"
      )
      if (!explicit) {
        await b.send("Заявки", 2)
        assert.deepEqual(b.texts(), [terms.DESCRIPTION])
      }
      const next = recoveryBot(storage)
      await next.send(answer, 3)
      assert.equal(storage.read(key)?.hasTermsAgreement, answer === terms.YES)
      assert.equal(
        next.texts().includes("Основное меню:"),
        !explicit && answer === terms.YES
      )
      assert.equal(
        next.texts()[0],
        answer === terms.YES ? terms.YES_REPLY : terms.NO_REPLY
      )
      assertCleared(storage.read(key)!)
    }
  }
})

for (const [command, expected] of [
  ["/start", BOT_TEXTS.WELCOME],
  ["/menu", "Основное меню:"],
  ["/manual", MANUAL_COMMAND_UNAVAILABLE_TEXT],
  ["/requisites", "TBC Bank"],
  ["/terms", terms.DESCRIPTION],
]) {
  it("exits protection only after delivery of " + command, async (t) => {
    t.mock.method(console, "error", () => undefined)
    for (const shown of [false, true]) {
      for (const suffix of ["", "@DoM_Test_Bot"]) {
        const storage = blocked()
        if (shown) await recoveryBot(storage).send("old", 1)
        const before = storage.read(key)
        const refused = recoveryBot(storage, {
          authMiddleware: async (ctx) => {
            await ctx.reply(BOT_TEXTS.UNAVAILABLE)
          },
        })
        await refused.send(command + suffix, 2)
        assert.equal(
          storage.read(key)?.passwordResetScreen,
          before?.passwordResetScreen
        )
        assert.equal(storage.read(key)?.awaitingPasswordMenuReset, true)
        const failed = recoveryBot(storage, {}, (c) =>
          c.method === "sendMessage" ? new Error("delivery failed") : undefined
        )
        await failed.send(command + suffix, 3)
        assert.equal(storage.read(key)?.awaitingPasswordMenuReset, true)
        assert.equal(storage.read(key)?.passwordResetScreen, undefined)
        assert.ok(
          !("conversation" in storage.read(key)!) ||
            !Reflect.get(storage.read(key)!, "conversation")
        )
        if (shown) await recoveryBot(storage).send("old", 4)
        const next = recoveryBot(storage)
        await next.send(command + suffix, 5)
        assert.equal(next.auth.length, 1)
        assert.equal(next.texts().length, 1)
        assert.ok(String(next.texts()[0]).includes(expected))
        assertCleared(storage.read(key)!)
        if (command !== "/menu")
          assert.ok(!Reflect.get(storage.read(key)!, "conversation"))
      }
    }
  })
}

it("quarantines arguments, quotes, edits and captions without executing commands", async () => {
  const storage = blocked()
  const b = recoveryBot(storage)
  const token = "x".repeat(43)
  await b.send("/menu extra", 1)
  assert.deepEqual(b.texts(), ["Основное меню:"])
  const shown = storage.read(key)
  let n = 2
  for (const arg of [
    "/menu extra",
    "/menu@dom_test_bot extra",
    "/start extra",
    "/manual text",
    "/terms text",
    "/requisites text",
    "/unknown",
    "/menu@OtherBot",
  ]) {
    await b.send(arg, ++n)
    await b.send(arg, ++n, { entities: undefined })
    assert.ok(storage.read("password-input/201/" + n))
  }
  await b.send("/menu extra", ++n, {
    entities: [
      { type: "bot_command", offset: 0, length: 5 },
      { type: "bold", offset: 6, length: 5 },
    ],
  })
  await b.send("/menu", ++n, { quote: { text: "/menu" } })
  await b.send("/menu", ++n, { reply_to_message: { message_id: 1 } })
  for (const cmd of ["/menu@dom_test_bot", "/start app_" + token]) {
    const msg = messageUpdate(cmd, { updateId: ++n }).message!
    await b.bot.handleUpdate({
      update_id: ++n,
      edited_message: { ...msg, edit_date: msg.date + 1 },
    })
    await b.send("", ++n, {
      text: undefined,
      photo: [],
      caption: cmd,
      caption_entities: msg.entities,
    })
  }
  assert.equal(b.auth.length, 1)
  assert.deepEqual(b.texts(), ["Основное меню:"])
  assert.deepEqual(storage.read(key), shown)
})

it("invalidates an absent or contradictory screen and replaces a choice on role or release change", async () => {
  for (const mode of ["absent", "bad", "wrong dialog", "roles", "version"]) {
    const storage = blocked()
    await recoveryBot(storage).send("old", 1)
    const saved = storage.read(key)!
    if (mode === "absent") Reflect.deleteProperty(saved, "conversation")
    if (mode === "wrong dialog")
      Object.assign(saved, { conversation: { terms_agreement: [{}] } })
    if (mode === "bad") Reflect.set(saved, "passwordResetScreen", "bad")
    storage.write(key, saved)
    let calls = 0
    const b = recoveryBot(storage, {
      conversationVersion: mode === "version" ? 25 : 24,
      authMiddleware: async (ctx, next) => {
        calls++
        if (mode === "roles")
          ctx.session.user = makeUser({ roles: [ROLES.USER] })
        await next()
      },
    })
    await b.send("Заявки", 2)
    assert.equal(calls, 1)
    assert.deepEqual(b.texts(), [
      ...(mode === "roles"
        ? [BOT_TEXTS.RECOVERY_ACCESS_INTERRUPTED]
        : mode === "version"
        ? [BOT_TEXTS.RECOVERY_RELEASE_INTERRUPTED]
        : []),
      "Основное меню:",
    ])
    assert.equal(storage.read(key)?.passwordResetScreen, "menu")
    if (mode === "roles")
      assert.doesNotMatch(JSON.stringify(b.telegram.calls), /Заявки/)
  }
})

it("keeps the original reason after a failed notice or menu and serializes a quick second press", async (t) => {
  t.mock.method(console, "error", () => undefined)
  for (const failedText of [
    BOT_TEXTS.RECOVERY_RELEASE_INTERRUPTED,
    "Основное меню:",
  ]) {
    const storage = blocked()
    await recoveryBot(storage).send("first", 1)
    const next = recoveryBot(storage, { conversationVersion: 25 }, (c) =>
      c.payload.text === failedText ? new Error("failed") : undefined
    )
    await next.send("Заявки", 2)
    assert.deepEqual(storage.read(key)?.interactionState?.pendingRecovery, {
      reason: "release",
      interruptedConversation: true,
    })
    assert.equal(storage.read(key)?.passwordResetScreen, undefined)
    const retry = recoveryBot(storage, { conversationVersion: 25 })
    await Promise.all([retry.send("Заявки", 3), retry.send("Заявки", 4)])
    assert.deepEqual(retry.texts(), [
      BOT_TEXTS.RECOVERY_RELEASE_INTERRUPTED,
      "Основное меню:",
      "Заявки:",
    ])
    assertCleared(storage.read(key)!)
  }
})

it("closes old course details without retaining content after loss of access metadata", async () => {
  for (const command of [
    "stale",
    "/menu",
    "/manual",
    "/terms",
    "/requisites",
    "/start",
  ]) {
    for (const retained of [true, "old summary", undefined] as const) {
      for (const result of ["deleted", "fallback", "retry", "restricted"]) {
        const storage = blocked({
          courseDetailMessageId: 600,
          courseDetailRetainedContent: retained,
        })
        const refused = recoveryBot(storage, {
          authMiddleware: async () => undefined,
        })
        await refused.send(command, 1)
        assert.equal(storage.read(key)?.courseDetailMessageId, 600)
        const b = recoveryBot(storage, {}, ({ method, payload }) => {
          if (
            payload.message_id !== 600 ||
            result === "deleted" ||
            (result === "fallback" && method === "editMessageText")
          )
            return
          return result === "restricted"
            ? new GrammyError(
                "rejected",
                { ok: false, error_code: 403, description: "Forbidden" },
                method,
                payload
              )
            : new Error("unavailable")
        })
        await b.send(command, 2)
        const cleanup = b.telegram.calls.filter(
          (c) => c.payload.message_id === 600
        )
        assert.equal(cleanup[0].method, "deleteMessage")
        if (result !== "deleted")
          assert.equal(cleanup[1].payload.text, "Карточка закрыта.")
        assert.equal(storage.read(key)?.courseDetailMessageId, undefined)
        assert.equal(
          storage.read(key)?.courseDetailCleanup?.[0]?.status,
          ["retry", "restricted"].includes(result) ? result : undefined
        )
        assert.equal(b.texts().length, 1)
        assert.ok(!JSON.stringify(b.telegram.calls).includes("old summary"))
      }
    }
  }
})

it("does not continue after a receipt write failure or change an invitation on foreign edits", async () => {
  const storage = blocked()
  const { adapter } = traceStorage(storage)
  adapter.write = () => {
    throw new Error("receipt refused")
  }
  const b = recoveryBot(adapter)
  await assert.rejects(b.send("old", 1))
  assert.equal(b.auth.length, 0)
  assert.equal(b.telegram.calls.length, 0)
  let id = 100
  for (const marked of [true, false])
    for (const caption of [true, false]) {
      storage.delete(key)
      const first = recoveryBot(storage)
      await first.bot.handleUpdate(foreignUpdate(id, caption, false, marked))
      assert.equal(storage.read(key), undefined)
      const saved = {
        ...sessionInit(),
        passwordInvitation: {
          id: "B",
          stage: "login" as const,
          chat: 201,
          sender: 101,
          actor: "user-1",
          target: "target",
          expectedLogin: null,
          expectedCredentialVersion: 0,
          expires: Date.now() + 60000,
          messageId: 50,
        },
      }
      storage.write(key, saved)
      const next = recoveryBot(storage)
      const edit = foreignUpdate(id, caption, true, marked, " changed")
      await next.bot.handleUpdate(edit)
      await next.bot.handleUpdate(edit)
      await next.bot.handleUpdate(foreignUpdate(id + 2, caption, false, marked))
      assert.deepEqual(storage.read(key), saved)
      assert.equal(next.auth.length, 0)
      assert.deepEqual(
        next.telegram.calls.map((c) => c.method),
        ["deleteMessage", "deleteMessage"]
      )
      assert.ok(storage.read("password-input/201/" + id))
      id += 3
    }
})
