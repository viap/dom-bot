import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { createConnection } from "mongoose"
import { MongoDBAdapter } from "@grammyjs/storage-mongodb"
import { createApplicationMessageReplyMiddleware } from "@/common/middlewares/applicationMessageReply"
import { noThreads, foreignUpdate } from "../helpers/menuRecovery"
import { createDomBot } from "@/createDomBot"
import { SessionData } from "@/common/types/sessionData"
import { ROLES } from "@/common/enums/roles"
import { getSessions } from "@/services/db/connectDB"
import { getMongoIntegrationConfig } from "../helpers/mongo"
import {
  callbackUpdate,
  installTelegramApiRecorder,
  messageUpdate,
} from "../helpers/telegram"
import { withMockedApiClient } from "../helpers/apiClientMock"
import { makeUser } from "../helpers/fixtures"

const config = getMongoIntegrationConfig()
test(
  "private password issuance excludes raw and quoted secrets from Mongo replay, logs and Telegram output",
  { skip: !config },
  async (t) => {
    const db = await createConnection(config!.url, {
      dbName: config!.dbName + "_password_" + Date.now(),
    }).asPromise()
    t.after(async () => {
      await db.dropDatabase()
      await db.close()
    })
    const collection = getSessions(db),
      storage = new MongoDBAdapter<SessionData>({ collection })
    const target = makeUser({ _id: "target", name: "Target" })
    let rejectDelete = false
    const publicCalls: unknown[] = []
    let roles = [ROLES.ADMIN],
      version = 0,
      fail = false,
      lostResponse = false,
      loseConfirmation = false
    let savedLogin: string | null = "target"
    let telegramUsername: string | undefined = "Telegram_User"
    let submittedLogin: string | undefined
    const secret = process.env.PROFILE_TEST_CANARY || randomUUID(),
      logs: unknown[][] = []
    const write = storage.write.bind(storage)
    t.mock.method(storage, "write", async (key: string, value: SessionData) => {
      assert.equal(JSON.stringify(value).includes(secret), false)
      await write(key, value)
    })
    for (const level of ["info", "log", "warn", "error", "debug"] as const)
      t.mock.method(console, level, (...args: unknown[]) => {
        logs.push(args)
      })
    const oldEnv = { ...process.env }
    Object.assign(process.env, {
      API_DEBUG: "true",
      API_URL: "http://local.test",
      NODE_ENV: "dev",
    })
    t.after(() => {
      for (const k of ["API_DEBUG", "API_URL", "NODE_ENV"]) {
        if (oldEnv[k] === undefined) delete process.env[k]
        else process.env[k] = oldEnv[k]
      }
    })
    const api = withMockedApiClient(async (c) => {
      if (c.url?.endsWith("/password-setup"))
        return {
          status: 200,
          data: {
            expectedLogin: savedLogin,
            telegramUsername,
            expectedCredentialVersion: version,
          },
        }
      if (c.method === "put") {
        if (fail) throw new Error("Uncertain test response")
        const body = JSON.parse(c.data)
        assert.ok(body.password === secret)
        if (body.expectedCredentialVersion !== version)
          throw new Error("Stale credential version")
        assert.equal(body.expectedLogin, savedLogin)
        submittedLogin = body.login
        savedLogin = body.login ?? savedLogin
        version++
        if (lostResponse) throw new Error("Connection closed after write")
        return { status: 200, data: { login: savedLogin } }
      }
      return { status: 200, data: [target] }
    })
    t.after(() => api.restore())
    const info = {
      id: 123,
      first_name: "DOM",
      is_bot: true as const,
      username: "dom_test_bot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
    }
    const outputs: ReturnType<typeof installTelegramApiRecorder>[] = []
    function start() {
      const bot = createDomBot({
        token: "123:test",
        botConfig: { botInfo: info },
        sessionStorage: storage,
        authMiddleware: async (ctx, next) => {
          ctx.session.user = makeUser({ roles })
          ctx.session.token = "test"
          await next()
        },
        applicationReplyMiddleware: createApplicationMessageReplyMiddleware({
          listThreads: async (input) => {
            publicCalls.push(input)
            return noThreads
          },
          receiveReply: async (input) => {
            publicCalls.push(input)
            return { accepted: false }
          },
        }),
      })
      const output = installTelegramApiRecorder(bot, {
        fail: (call) =>
          rejectDelete && call.method === "deleteMessage"
            ? new Error("cannot delete")
            : loseConfirmation &&
              call.method === "sendMessage" &&
              String(call.payload.text).startsWith("Временный пароль назначен.")
            ? new Error("Confirmation acknowledgement lost")
            : undefined,
      })
      outputs.push(output)
      return { bot, output }
    }
    let { bot, output } = start(),
      n = 2000
    const send = async (text: string, extra: Record<string, unknown> = {}) =>
      bot.handleUpdate(messageUpdate(text, { updateId: ++n, message: extra }))
    async function pressStaleButton() {
      const start = output.calls.length
      await bot.handleUpdate(callbackUpdate("stale", { updateId: ++n }))
      const calls = output.calls.slice(start)
      assert.deepEqual(
        calls.map((c) => c.method),
        ["answerCallbackQuery", "sendMessage"]
      )
      assert.equal(calls[0].payload.callback_query_id, "callback-" + n)
      assert.equal(calls[1].payload.text, "Выдача пароля закрыта.")
    }
    async function openLogin() {
      for (const text of [
        "/menu",
        "Пользователи",
        "Target",
        "Установить пароль",
      ])
        await send(text)
      const login = output.byMethod("sendMessage").at(-1)!.payload
      assert.match(String(login.text), /^Введите логин для панели\./)
      assert.doesNotMatch(String(login.text), /#|\/cancel/)
      return login
    }
    function buttons(message: Record<string, unknown>) {
      return (
        message.reply_markup as { keyboard: { text: string }[][] }
      ).keyboard
        .flat()
        .map((button) => button.text)
    }
    async function currentPrompt() {
      const item = (await storage.read("101/201"))!.passwordInvitation
      assert.ok(item?.messageId)
      const messages = output.byMethod("sendMessage")
      const navigation = messages.at(-2)!.payload
      assert.deepEqual(buttons(navigation), ["< логин", "Отмена"])
      const prompt = messages.at(-1)!.payload
      assert.equal(prompt.text, "Введите временный пароль.")
      assert.deepEqual(prompt.reply_markup, {
        force_reply: true,
      })
      return {
        message_id: item.messageId,
        from: info,
        text: String(prompt.text),
      }
    }
    async function open() {
      const login = await openLogin()
      assert.ok(buttons(login).includes("пароль >"))
      await send("пароль >")
      return currentPrompt()
    }
    const prompt = await open()
    const update = messageUpdate(secret, {
      updateId: ++n,
      message: { reply_to_message: prompt },
    })
    ;({ bot, output } = start())
    await bot.handleUpdate(update)
    const messages = output.byMethod("sendMessage")
    const confirmation = messages.find(
      (call) => call.payload.text === "Временный пароль назначен. Логин: target"
    )
    assert.ok(confirmation)
    assert.equal(confirmation.payload.reply_markup, undefined)
    assert.ok(buttons(messages.at(-1)!.payload).includes("Пользователи"))
    await bot.handleUpdate(update)
    assert.equal(output.byMethod("sendMessage").length, messages.length)
    assert.equal(version, 1)
    assert.equal(submittedLogin, undefined)
    ;({ bot, output } = start())
    await send("Пользователи")
    assert.ok(
      buttons(output.byMethod("sendMessage").at(-1)!.payload).includes("Target")
    )
    await send("quote", {
      reply_to_message: { message_id: update.update_id, text: secret },
      quote: { text: secret },
    })
    await bot.handleUpdate({
      update_id: ++n,
      edited_message: {
        ...("message" in update ? update.message : {}),
        text: secret,
      },
    } as never)
    for (const mode of ["cancel", "expiry", "lost-role", "error"]) {
      const reply = await open()
      if (mode === "cancel") await send("Отмена")
      if (mode === "expiry") {
        const state = (await storage.read("101/201"))!
        state.passwordInvitation!.expires = 0
        await storage.write("101/201", state)
      }
      if (mode === "lost-role") roles = [ROLES.USER]
      fail = mode === "error"
      await send(secret, { reply_to_message: reply })
      roles = [ROLES.ADMIN]
      fail = false
    }
    assert.equal(version, 1)
    const uncertain = await open(),
      beforeSubmission = (await storage.read("101/201"))!
    lostResponse = true
    const retry = messageUpdate(secret, {
      updateId: ++n,
      message: { reply_to_message: uncertain },
    })
    await bot.handleUpdate(retry)
    assert.equal(version, 2)
    // A crash loses the outer session acknowledgement. Replay the earlier
    // persisted invitation and the same update against the advanced API.
    await storage.write("101/201", beforeSubmission)
    ;({ bot, output } = start())
    lostResponse = false
    await bot.handleUpdate(retry)
    assert.equal(version, 2)
    // Recovery with a different Telegram delivery ID still meets the API CAS.
    await storage.write("101/201", beforeSubmission)
    await send(secret, { reply_to_message: uncertain })
    assert.equal(version, 2)

    savedLogin = null
    const initial = await openLogin()
    assert.match(String(initial.text), /telegram_user$/)
    await send("пароль >")
    await send(secret, { reply_to_message: await currentPrompt() })
    assert.equal(submittedLogin, "telegram_user")
    assert.equal(version, 3)

    const existing = await openLogin()
    assert.match(String(existing.text), /telegram_user$/)
    await send("  Custom_Login  ")
    await currentPrompt()
    await send("< логин")
    assert.match(
      String(output.byMethod("sendMessage").at(-1)?.payload.text),
      /custom_login$/
    )
    await send("  Final_Login  ")
    await send(secret, { reply_to_message: await currentPrompt() })
    assert.equal(submittedLogin, "final_login")
    assert.equal(version, 4)

    savedLogin = null
    telegramUsername = undefined
    assert.deepEqual(buttons(await openLogin()), ["Отмена"])
    await send("Отмена")
    assert.equal((await storage.read("101/201"))!.passwordInvitation, undefined)
    await openLogin()
    await send("manual_login")
    loseConfirmation = true
    await send(secret, { reply_to_message: await currentPrompt() })
    loseConfirmation = false
    assert.ok(
      buttons(output.byMethod("sendMessage").at(-1)!.payload).includes(
        "Пользователи"
      )
    )
    assert.equal(submittedLogin, "manual_login")
    assert.equal(version, 5)

    const stale = await open()
    await send("Отмена")
    await openLogin()
    const quoted: number[] = []
    const foreignInput = async (reply?: typeof stale) => {
      for (const marked of [true, false]) {
        const event = foreignUpdate(
          ++n,
          false,
          false,
          marked,
          marked ? " " + secret : ""
        )
        if (reply) Object.assign(event.message!, { reply_to_message: reply })
        const before = (await storage.read("101/201"))!
        const start = output.calls.length
        const requests = api.calls.length
        rejectDelete = true
        await bot.handleUpdate(event)
        rejectDelete = false
        assert.equal(api.calls.length, requests)
        assert.deepEqual(
          output.calls.slice(start).map((call) => call.method),
          ["deleteMessage"]
        )
        assert.ok(await storage.read("password-input/201/" + n))
        assert.deepEqual(await storage.read("101/201"), before)
        quoted.push(n)
      }
    }
    for (const stage of ["login", "password"]) {
      const before = (await storage.read("101/201"))!.passwordInvitation!
      assert.equal(before.stage, stage)
      const start = output.byMethod("sendMessage").length
      for (const text of [
        stale.text,
        "Введите логин для панели.",
        "Выдача временного пароля DOM #legacy",
        "1/1 | Введите ПАРОЛЬ",
        "1/1 | Введите ПАРОЛЬ для TEST",
      ]) {
        const old = { ...stale, text }
        await send(secret, { reply_to_message: old })
        await foreignInput(old)
      }
      await foreignInput()
      await foreignInput({
        ...stale,
        message_id: before.messageId!,
        text: stage === "login" ? "Введите логин для панели." : stale.text,
      })
      assert.equal(output.byMethod("sendMessage").length, start)
      assert.deepEqual(
        (await storage.read("101/201"))!.passwordInvitation,
        before
      )
      assert.equal(version, 5)
      if (stage === "login") await send("manual_login")
    }
    await send(secret, { reply_to_message: await currentPrompt() })
    assert.equal(version, 6)
    for (const invalid of [
      "missing id",
      "self target",
      "wrong sender",
      "wrong chat",
      "wrong stage",
    ]) {
      const reply = await open()
      const state = (await storage.read("101/201"))!
      const invitation = state.passwordInvitation!
      if (invalid === "missing id") delete invitation.messageId
      if (invalid === "self target") invitation.target = invitation.actor
      if (invalid === "wrong sender") invitation.sender++
      if (invalid === "wrong chat") invitation.chat++
      if (invalid === "wrong stage") invitation.stage = "login"
      await storage.write("101/201", state)
      await send(secret, { reply_to_message: reply })
      assert.equal(version, 6)
      assert.equal(
        (await storage.read("101/201"))?.passwordInvitation,
        undefined
      )
    }
    const previousPrompt = await open()
    const olderSession = (await storage.read("101/201"))!
    olderSession.interactionState = { conversationVersion: 21 }
    await storage.write("101/201", olderSession)
    await send(secret, {
      reply_to_message: {
        ...previousPrompt,
        text:
          "Выдача временного пароля DOM #" +
          olderSession.passwordInvitation!.id,
      },
    })
    assert.equal((await storage.read("101/201"))!.passwordInvitation, undefined)
    assert.equal(version, 6)
    // Captured by driving the v20 Bot through /menu -> Пользователи -> Legacy Target -> Установить пароль.
    const legacy = JSON.parse(
      readFileSync("test/integration/password-menu-v20.json", "utf8")
    )
    assert.ok(JSON.stringify(legacy.conversation).includes("Введите *ПАРОЛЬ*"))
    await storage.write("101/201", legacy)
    await foreignInput()
    await send(secret, { quote: { text: secret } })
    assert.equal(
      (await storage.read("101/201"))?.awaitingPasswordMenuReset,
      true
    )
    await foreignInput()
    rejectDelete = true
    await send(secret)
    rejectDelete = false
    await foreignInput()
    const recovered = await storage.read("101/201")
    assert.equal(recovered?.passwordResetScreen, "menu")
    assert.equal(
      output.byMethod("sendMessage").at(-1)?.payload.text,
      "Основное меню:"
    )
    const beforeCallback = output.calls.length
    await bot.handleUpdate(callbackUpdate("stale", { updateId: ++n }))
    assert.deepEqual(
      output.calls.slice(beforeCallback).map((c) => c.method),
      ["answerCallbackQuery"]
    )
    assert.equal(
      (await storage.read("101/201"))?.awaitingPasswordMenuReset,
      true
    )
    // v20 sent MarkdownV2, while Telegram's reply_to_message.text contains
    // the rendered prompt. A late reply must leave the new menu/form intact.
    await send("/menu")
    ;({ bot, output } = start())
    for (const message_id of quoted) {
      await send("quoted foreign input", {
        reply_to_message: { message_id, text: "/Example@OtherBot " + secret },
        quote: { text: secret },
      })
    }
    assert.equal(output.calls.length, 0)
    const previousVersion = version
    const oldPrompt = {
      message_id: 57,
      from: info,
      text: "1/1 | Введите ПАРОЛЬ для LEGACY TARGET",
    }
    const lateId = n + 1
    await send(secret, { reply_to_message: oldPrompt })
    assert.ok(
      output
        .byMethod("deleteMessage")
        .some((c) => c.payload.message_id === lateId)
    )
    assert.equal(output.byMethod("sendMessage").length, 0)
    await send("quoted reply", {
      reply_to_message: { message_id: lateId, text: secret },
      quote: { text: secret },
    })
    await send("Пользователи")
    assert.ok(
      buttons(output.byMethod("sendMessage").at(-1)!.payload).includes("Target")
    )
    await send("Target")
    await send("Установить пароль")
    await send("пароль >")
    const current = await currentPrompt()
    await send(secret, {
      reply_to_message: { ...oldPrompt, text: "1/1 | Введите ПАРОЛЬ" },
    })
    assert.equal(
      (await storage.read("101/201"))?.passwordInvitation?.messageId,
      current.message_id
    )
    assert.equal(version, previousVersion)
    await send(secret, { reply_to_message: current })
    assert.equal(version, previousVersion + 1)
    await open()
    await pressStaleButton()
    assert.equal((await storage.read("101/201"))?.passwordInvitation, undefined)
    assert.equal(version, previousVersion + 1)
    const group = { id: -456, type: "group", title: "Test" }
    for (const text of ["/menu", "Пользователи", "Target", "Установить пароль"])
      await bot.handleUpdate(
        messageUpdate(text, { updateId: ++n, chat: group })
      )
    assert.ok(
      !output
        .byMethod("sendMessage")
        .some(
          (c) =>
            c.payload.chat_id === group.id &&
            /Введите (логин для панели|временный пароль)/.test(
              String(c.payload.text)
            )
        )
    )
    assert.equal(
      JSON.stringify(await collection.find({}).toArray()).includes(secret),
      false
    )
    assert.equal(
      JSON.stringify(outputs.map((x) => x.calls)).includes(secret),
      false
    )
    assert.equal(JSON.stringify(logs).includes(secret), false)
    assert.equal(JSON.stringify(publicCalls).includes(secret), false)
    assert.equal(
      JSON.stringify(api.calls.filter((c) => c.method !== "put")).includes(
        secret
      ),
      false
    )
  }
)
