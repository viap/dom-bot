import { createApplicationMessageReplyMiddleware } from "@/common/middlewares/applicationMessageReply"
import { checkApplicationThreadSwitch, checkInterruptedThreadPrompt } from "../helpers/applicationInboxHarness"
import { checkApplicationInboxCli } from "../helpers/applicationInboxCli"
import { checkIgnoredUpdates, recoveryBot, key, traceStorage, noThreads, foreignUpdate } from "../helpers/menuRecovery"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { after, before, describe, it } from "node:test"
import * as MongoStorage from "@grammyjs/storage-mongodb"
import { createDomBot, sessionInit } from "@/createDomBot"
import { BOT_TEXTS } from "@/common/enums/botTexts"
import { CONVERSATION_VERSION } from "@/common/consts/conversationVersion"
import { ROLES } from "@/common/enums/roles"
import { makeClient, makePsychologist, makeUser } from "../helpers/fixtures"
import {
  courseReplyButton,
  recordedReplyScreen,
  installTelegramApiRecorder,
  messageUpdate,
} from "../helpers/telegram"
import { BotConfig, MiddlewareFn } from "grammy"
import { MyContext } from "@/common/types/myContext"
import { SessionData } from "@/common/types/sessionData"
import { withMockedApiClient } from "../helpers/apiClientMock"
import { MENU_ITEM_TYPES } from "@/components/MenuBlock/enums/menuItemTypes"
import { getSessions } from "@/services/db/connectDB"
import { mongoAssignmentReports } from "@/components/NotificationListener/applicationAssignments"
import {
  createMongoIntegrationConnection,
  getMongoIntegrationConfig,
} from "../helpers/mongo"

import {
  entryId,
  instant,
  ownerId,
  receipt,
  userId,
  version,
} from "../helpers/courseApi"

const mongoConfig = getMongoIntegrationConfig()

describe("Mongo session storage integration", { skip: !mongoConfig }, () => {
  let connection: Awaited<ReturnType<typeof createMongoIntegrationConnection>>

  before(async () => {
    connection = await createMongoIntegrationConnection()
  })

  after(async () => {
    if (connection) {
      await getSessions(connection).deleteMany({})
      await connection.close()
    }
  })

  it("creates, reads, updates, and deletes sessions", async () => {
    assert.ok(connection)
    const collection = getSessions(connection)
    const adapter = new MongoStorage.MongoDBAdapter<SessionData>({ collection })

    await adapter.write("101/201", {
      hasTermsAgreement: true,
      quizAnswers: {},
      token: "first-token",
    })
    assert.equal((await adapter.read("101/201"))?.token, "first-token")

    await adapter.write("101/201", {
      hasTermsAgreement: true,
      quizAnswers: {},
      token: "updated-token",
    })
    assert.equal((await adapter.read("101/201"))?.token, "updated-token")

    await adapter.delete("101/201")
    assert.equal(await adapter.read("101/201"), undefined)
  })

  it("MSG-10: switches through Mongo faults and recreated Bot/adapter middleware", async (t) => {
    assert.ok(connection)
    t.mock.method(console, "error", () => undefined)
    const collection = getSessions(connection)
    await checkApplicationThreadSwitch(() => new MongoStorage.MongoDBAdapter<SessionData>({ collection }))
  })

  it("MSG-10: Mongo survives interruption after B's prompt before its final session write", async t => {
    assert.ok(connection)
    t.mock.method(console, "error", () => undefined)
    t.mock.method(console, "warn", () => undefined)
    const collection = getSessions(connection)
    await checkInterruptedThreadPrompt(() => new MongoStorage.MongoDBAdapter<SessionData>({ collection }))
  })

  it("executes the joint-check CLI with Mongo sessions and a synthetic local HTTP upstream", async () => {
    assert.ok(connection)
    await checkApplicationInboxCli(new MongoStorage.MongoDBAdapter<SessionData>({ collection: getSessions(connection) }))
  })

  it("recovers a confirmed assignment receipt across Mongo report-store instances", async () => {
    assert.ok(connection?.db)
    const db = connection.db
    const store = () =>
      mongoAssignmentReports(db.collection("application_assignment_reports"))
    const report = {
      _id: randomUUID(),
      result: { outcome: "sent" as const, messageId: 42 },
    }
    await store().save(report)
    try {
      await store().save({ ...report, result: { outcome: "unknown" } })
      assert.deepEqual(
        (await store().pending()).find(({ _id }) => _id === report._id),
        report
      )
    } finally {
      await store().remove(report._id)
    }
    assert.ok(!(await store().pending()).some(({ _id }) => _id === report._id))
  })

  it("persists sessions across adapter instances and isolates users/chats", async () => {
    assert.ok(connection)
    const collection = getSessions(connection)
    const firstAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection,
    })
    const secondAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection,
    })

    await firstAdapter.write("101/201", {
      hasTermsAgreement: true,
      quizAnswers: {},
      token: "private-token",
    })
    await firstAdapter.write("101/301", {
      hasTermsAgreement: false,
      quizAnswers: {},
      token: "group-token",
    })

    assert.equal((await secondAdapter.read("101/201"))?.token, "private-token")
    assert.equal((await secondAdapter.read("101/301"))?.token, "group-token")
  })

  it("persists an active application reply selection across adapter recreation", async () => {
    assert.ok(connection)
    const collection = getSessions(connection)
    const firstAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection,
    })
    await firstAdapter.write("application-reply", {
      hasTermsAgreement: true,
      quizAnswers: {},
      applicationMessaging: {
        selectedApplicationId: "507f1f77bcf86cd799439031",
        selectedAt: 1_000,
        hasThreads: true,
      },
    })

    const secondAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection,
    })
    assert.deepEqual(
      (await secondAdapter.read("application-reply"))?.applicationMessaging,
      {
        selectedApplicationId: "507f1f77bcf86cd799439031",
        selectedAt: 1_000,
        hasThreads: true,
      }
    )
  })

  it("submits the exact confirmed form after recreating the Bot and Mongo adapter", async (t) => {
    assert.ok(connection)
    const collection = getSessions(connection)
    const firstAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection,
    })
    const secondAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection,
    })
    const key = "701/201"
    const previousUrl = process.env.API_URL
    process.env.API_URL = "http://stage4b.test"
    const mock = withMockedApiClient((config) =>
      config.url?.endsWith("/add-new-client")
        ? { status: 201, data: true }
        : { status: 200, data: { threads: [] } }
    )
    t.after(() => {
      mock.restore()
      if (previousUrl === undefined) delete process.env.API_URL
      else process.env.API_URL = previousUrl
    })
    const makeBot = (sessionStorage: typeof firstAdapter) =>
      createDomBot({
        token: "123:test",
        botConfig: {
          botInfo: {
            id: 123,
            is_bot: true,
            first_name: "Test",
            username: "test_bot",
            can_join_groups: false,
            can_read_all_group_messages: false,
            supports_inline_queries: false,
          },
        },
        sessionStorage,
        authMiddleware: async (ctx, next) => {
          ctx.session.token = "synthetic"
          ctx.session.user = makeUser({ roles: [ROLES.PSYCHOLOGIST] })
          ctx.session.psychologist = makePsychologist()
          await next()
        },
      })
    const first = makeBot(firstAdapter)
    const telegram = installTelegramApiRecorder(first)
    let updateId = 0
    const from = { id: 701 }
    for (const value of [
      "/menu",
      "Мои клиенты",
      "Добавить клиента",
      "Synthetic",
      "Завершить",
    ]) {
      await first.handleUpdate(
        messageUpdate(value, { updateId: ++updateId, from })
      )
    }
    const create = courseReplyButton(
      recordedReplyScreen(telegram.byMethod("sendMessage")),
      "create"
    )
    const saved = (await secondAdapter.read(key))?.manualClientForm
    assert.ok(saved)
    assert.equal(saved.submission, "draft")
    assert.match(saved.operationId, /^[a-f0-9]{24}$/)
    assert.equal(Object.hasOwn(saved, "descr"), false)
    const posts = () =>
      mock.calls.filter((c) => c.url?.endsWith("/add-new-client"))
    assert.deepEqual(posts(), [])
    const secondBot = makeBot(secondAdapter)
    installTelegramApiRecorder(secondBot)
    const submit = () => messageUpdate(create, { updateId: ++updateId, from })
    await secondBot.handleUpdate(submit())
    await secondBot.handleUpdate(submit())
    assert.deepEqual(
      posts().map((c) => c.data),
      [{ name: "Synthetic", operationId: saved.operationId }]
    )
    assert.equal((await firstAdapter.read(key))?.manualClientForm, undefined)
    const marker = await firstAdapter.read("manual-client-attempt/" + key)
    assert.equal(marker?.manualClientAttempt?.operationId, saved.operationId)
    assert.match(marker?.manualClientAttempt?.attemptId ?? "", /^[a-f0-9]{24}$/)
    assert.deepEqual(Object.keys(marker?.manualClientAttempt ?? {}).sort(), [
      "attemptId",
      "operationId",
    ])
    assert.doesNotMatch(JSON.stringify(marker), /Synthetic|token|descr/)
  })

  it("resolves a reply keyboard selection from Mongo replay to its original row after a Bot restart", async (t) => {
    assert.ok(connection)
    const collection = getSessions(connection)
    const firstAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection,
    })
    const secondAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection,
    })
    const previousUrl = process.env.API_URL
    process.env.API_URL = "http://stage4c.test"
    const secondId = "f" + entryId.slice(1)
    const rows = [entryId, secondId].map((id, index) => ({
      ...makeClient({
        user: makeUser({ _id: userId }),
        descr: "Synthetic card " + index,
      }),
      clientEntryId: id,
      therapyRequestId: null,
      psychologistId: ownerId,
      status: "archived",
      transitionedAt: instant,
      allowedActions: ["restore"],
      expectedVersion: version,
      acceptancePending: false,
      sessions: [],
      personHours: 0,
    }))
    let reorder = false
    const mock = withMockedApiClient((config) => {
      const path = new URL(config.url!).pathname
      if (path === "/psychologists/me/clients") {
        assert.deepEqual(config.params, { status: "archived" })
        return {
          status: 200,
          data: structuredClone(reorder ? [...rows].reverse() : rows),
        }
      }
      if (path === "/psychologists/me/clients/" + secondId)
        return { status: 200, data: structuredClone(rows[1]) }
      return { status: 200, data: { threads: [] } }
    })
    t.after(() => {
      mock.restore()
      if (previousUrl === undefined) delete process.env.API_URL
      else process.env.API_URL = previousUrl
    })
    const makeBot = (sessionStorage: typeof firstAdapter) =>
      createDomBot({
        token: "123:test",
        botConfig: {
          botInfo: {
            id: 123,
            is_bot: true,
            first_name: "Test",
            username: "test_bot",
            can_join_groups: false,
            can_read_all_group_messages: false,
            supports_inline_queries: false,
          },
        },
        sessionStorage,
        authMiddleware: async (ctx, next) => {
          ctx.session.token = "synthetic"
          ctx.session.user = makeUser({ roles: [ROLES.PSYCHOLOGIST] })
          ctx.session.psychologist = makePsychologist({ _id: ownerId })
          await next()
        },
      })
    const firstBot = makeBot(firstAdapter)
    const telegram = installTelegramApiRecorder(firstBot)
    const from = { id: 702 }
    let updateId = 0
    for (const value of ["/menu", "Мои клиенты", "Архив"])
      await firstBot.handleUpdate(
        messageUpdate(value, { updateId: ++updateId, from })
      )
    const messageId = 1000 + telegram.byMethod("sendMessage").length
    reorder = true
    const secondBot = makeBot(secondAdapter)
    const afterRestart = installTelegramApiRecorder(secondBot, {
      initialMessageId: messageId,
    })
    const row = courseReplyButton(
      recordedReplyScreen(telegram.byMethod("sendMessage")),
      "row1"
    )
    const pick = () => messageUpdate(row, { updateId: ++updateId, from })
    await secondBot.handleUpdate(pick())
    await secondBot.handleUpdate(pick())
    assert.match(
      String(afterRestart.byMethod("sendMessage").at(-1)?.payload.text),
      /Synthetic card 1/
    )
    assert.deepEqual(
      mock.calls
        .filter((c) => c.url?.includes("/clients"))
        .map((c) => new URL(c.url!).pathname),
      [
        "/psychologists/me/clients",
        "/psychologists/me/clients/" + secondId,
        "/psychologists/me/clients/" + secondId,
      ]
    )
    assert.ok(
      mock.calls
        .filter((c) => c.url?.includes("/clients"))
        .every((c) => c.method === "get")
    )
  })

  for (const [index, scenario] of (
    [
      "lost response",
      "incompatible release",
      "changed access",
      "cancelled action",
      "failed update",
    ] as const
  ).entries()) {
    it("protects Mongo archive replay after " + scenario, async (t) => {
      assert.ok(connection)
      const collection = getSessions(connection)
      const firstAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
        collection,
      })
      const secondAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
        collection,
      })
      const previousUrl = process.env.API_URL
      process.env.API_URL = "http://stage4d.test"
      const list = "/psychologists/me/clients"
      const profile = makePsychologist({ _id: ownerId })
      const user = makeUser({ _id: userId })
      const privateComment = "SyntheticPrivateReplayCanary"
      let restored = false
      let authorized = true
      const mock = withMockedApiClient((config) => {
        const path = new URL(config.url!).pathname
        if (
          config.method === "post" &&
          path === list + "/" + entryId + "/restore"
        ) {
          if (!restored) {
            restored = true
            throw new Error("Synthetic response loss")
          }
          return {
            status: 200,
            data: { ...receipt, therapyRequestId: null, status: "active" },
          }
        }
        const card = {
          ...makeClient({ user }),
          clientEntryId: entryId,
          therapyRequestId: null,
          psychologistId: ownerId,
          status: restored ? "active" : "archived",
          transitionedAt: instant,
          allowedActions: [restored ? "archive" : "restore"],
          expectedVersion: restored ? "e".repeat(64) : version,
          ...(!restored && {
            archive: {
              comment: privateComment,
              archivedAt: instant,
              archivedBy: userId,
            },
          }),
          sessions: [],
          personHours: 0,
        }
        if (path === list)
          return {
            status: 200,
            data:
              (config.params?.status === "archived") !== restored ? [card] : [],
          }
        if (path === list + "/" + entryId) return { status: 200, data: card }
        return { status: 200, data: { threads: [] } }
      })
      t.after(() => {
        mock.restore()
        if (previousUrl === undefined) delete process.env.API_URL
        else process.env.API_URL = previousUrl
      })
      const create = (
        sessionStorage: typeof firstAdapter,
        conversationVersion: number
      ) =>
        createDomBot({
          token: "123:test",
          sessionStorage,
          conversationVersion,
          botConfig: {
            botInfo: {
              id: 123,
              is_bot: true,
              first_name: "Test",
              username: "test_bot",
              can_join_groups: false,
              can_read_all_group_messages: false,
              supports_inline_queries: false,
            },
          },
          authMiddleware: async (ctx, next) => {
            ctx.session.token = "synthetic"
            ctx.session.user = makeUser({
              _id: "9".repeat(24),
              roles: [authorized ? ROLES.PSYCHOLOGIST : ROLES.USER],
            })
            if (authorized) ctx.session.psychologist = profile
            else delete ctx.session.psychologist
            await next()
          },
        })
      const firstBot = create(
        firstAdapter,
        scenario === "incompatible release"
          ? CONVERSATION_VERSION - 1
          : CONVERSATION_VERSION
      )
      let failNextReply = false
      const firstTelegram = installTelegramApiRecorder(firstBot, {
        fail: ({ method }) => {
          if (method !== "sendMessage" || !failNextReply) return
          failNextReply = false
          return new Error("Synthetic Telegram failure")
        },
      })
      const from = { id: 704 + index }
      const sessionKey = from.id + "/201"
      const stored = async () =>
        JSON.stringify(await secondAdapter.read(sessionKey))
      let updateId = 0
      for (const value of ["/menu", "Мои клиенты", "Архив"]) {
        await firstBot.handleUpdate(
          messageUpdate(value, { from, updateId: ++updateId })
        )
      }
      const firstMessages = () => firstTelegram.byMethod("sendMessage")
      const firstMessageId = () => 1000 + firstMessages().length
      const click = (action: string, messageId: number) =>
        messageUpdate(
          courseReplyButton(
            recordedReplyScreen(firstMessages(), messageId),
            action
          ),
          {
            from,
            updateId: ++updateId,
          }
        )
      await firstBot.handleUpdate(click("row0", firstMessageId()))
      assert.ok((await stored()).includes(privateComment))
      assert.equal(await secondAdapter.read(from.id + "/202"), undefined)
      assert.equal(await secondAdapter.read(from.id + 100 + "/201"), undefined)
      if (scenario === "cancelled action" || scenario === "failed update") {
        if (scenario === "cancelled action")
          await firstBot.handleUpdate(click("restore", firstMessageId()))
        const saved = await stored()
        const navigation = click("back", firstMessageId())
        if (scenario === "failed update") {
          failNextReply = true
          await assert.rejects(firstBot.handleUpdate(navigation))
          assert.ok(
            (await stored()) === saved,
            "Failed update wrote its session"
          )
        } else {
          await firstBot.handleUpdate(navigation)
          assert.ok((await stored()).includes(privateComment))
        }
        await firstBot.handleUpdate(
          messageUpdate("/start", { from, updateId: ++updateId })
        )
        assert.ok(!(await stored()).includes(privateComment))
        assert.equal(restored, false)
        return
      }
      if (scenario !== "changed access")
        await firstBot.handleUpdate(click("restore", firstMessageId()))
      if (scenario === "lost response") {
        await firstBot.handleUpdate(
          click("confirmTransition", firstMessageId())
        )
        assert.match(
          String(firstTelegram.byMethod("sendMessage").at(-1)?.payload.text),
          /не удалось подтвердить/
        )
      }
      const messageId = firstMessageId()
      const secondBot = create(secondAdapter, CONVERSATION_VERSION)
      const secondTelegram = installTelegramApiRecorder(secondBot, {
        initialMessageId: messageId,
      })
      if (scenario === "changed access") authorized = false
      await secondBot.handleUpdate(
        click(
          scenario === "lost response"
            ? "repeat"
            : scenario === "changed access"
            ? "restore"
            : "confirmTransition",
          messageId
        )
      )
      const writes = mock.calls.filter(
        ({ method, url }) =>
          method === "post" && new URL(url!).pathname.startsWith(list + "/")
      )
      if (scenario === "lost response") {
        assert.deepEqual(
          writes.map(({ data }) => data),
          [{ expectedVersion: version }, { expectedVersion: version }]
        )
        assert.ok(
          writes.every(
            ({ url }) =>
              new URL(url!).pathname === list + "/" + entryId + "/restore"
          )
        )
        assert.match(
          String(secondTelegram.byMethod("sendMessage").at(-1)?.payload.text),
          /Список клиентов/
        )
        assert.ok((await stored()).includes(privateComment))
        await secondBot.handleUpdate(
          messageUpdate("/start", { from, updateId: ++updateId })
        )
        assert.ok(!(await stored()).includes(privateComment))
      } else {
        assert.equal(writes.length, 0)
        assert.equal(
          secondTelegram.byMethod("sendMessage")[0].payload.text,
          scenario === "changed access"
            ? BOT_TEXTS.RECOVERY_ACCESS_INTERRUPTED
            : BOT_TEXTS.RECOVERY_RELEASE_INTERRUPTED
        )
        assert.ok(
          secondTelegram
            .byMethod("deleteMessage")
            .some(({ payload }) => payload.message_id === messageId)
        )
        assert.ok(!(await stored()).includes(privateComment))
      }
    })
  }

  it("characterizes malformed stored data as adapter passthrough", async () => {
    assert.ok(connection)
    const collection = getSessions(connection)
    const adapter = new MongoStorage.MongoDBAdapter<SessionData>({ collection })

    await collection.insertOne({
      key: "malformed",
      value: { stale: true },
    } as never)

    assert.deepEqual(await adapter.read("malformed"), { stale: true })
  })

  it("keeps cleared optional fields absent across adapter recreation", async () => {
    assert.ok(connection)
    const collection = getSessions(connection)
    const firstAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection,
    })
    const user = makeUser({ roles: [ROLES.USER, ROLES.PSYCHOLOGIST] })
    const session: SessionData = {
      hasTermsAgreement: true,
      quizAnswers: {},
      psychologist: makePsychologist({ user }),
      menuDeepLink: { goTo: MENU_ITEM_TYPES.THERAPY_REQUESTS_NEW },
    }

    await firstAdapter.write("cleared-fields", session)
    delete session.psychologist
    delete session.menuDeepLink
    await firstAdapter.write("cleared-fields", session)

    const secondAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection,
    })
    const stored = await secondAdapter.read("cleared-fields")
    assert.equal(Object.hasOwn(stored || {}, "psychologist"), false)
    assert.equal(Object.hasOwn(stored || {}, "menuDeepLink"), false)
    assert.equal(Object.hasOwn(stored || {}, "syncedCommandsKey"), false)
  })

  it("saves a confirmed clean screen atomically across a failed replacement and restarts", async (t) => {
    assert.ok(connection)
    const collection = getSessions(connection)
    await collection.deleteMany({})
    const open = () =>
      new MongoStorage.MongoDBAdapter<SessionData>({ collection })
    const secret = randomUUID()
    const logs: unknown[] = []
    for (const level of ["log", "warn", "error", "info", "debug"] as const)
      t.mock.method(console, level, (...args: unknown[]) => logs.push(args))
    const seen: unknown[] = []
    const applicationReplyMiddleware = createApplicationMessageReplyMiddleware({
      listThreads: async (input) => {
        seen.push(input)
        return noThreads
      },
      receiveReply: async (input) => {
        seen.push(input)
        return { accepted: true, stored: true }
      },
    })
    await open().write(
      key,
      Object.assign(sessionInit(20), {
        conversation: { old: "Установить пароль" },
        applicationMessaging: {
          selectedApplicationId: "old",
          selectedAt: Date.now(),
        },
        quizAnswers: { preserved: { answer: "yes" } },
      })
    )
    const failed = recoveryBot(open(), { applicationReplyMiddleware }, (c) =>
      c.method === "sendMessage" || c.method === "deleteMessage"
        ? new Error("failed")
        : undefined
    )
    await failed.send(secret, 100)
    const saved = await open().read(key)
    assert.equal(saved?.awaitingPasswordMenuReset, true)
    assert.ok(!Object.hasOwn(saved!, "passwordResetScreen"))
    assert.ok(!Reflect.get(saved!, "conversation"))
    assert.ok(!saved?.applicationMessaging?.selectedApplicationId)
    const { adapter, operations } = traceStorage(open())
    const displayed = recoveryBot(adapter, { applicationReplyMiddleware })
    await displayed.send("Заявки", 101)
    assert.deepEqual(displayed.texts(), ["Основное меню:"])
    assert.equal(operations.filter((op) => op === "write session").length, 1)
    const shown = await open().read(key)
    assert.equal(shown?.passwordResetScreen, "menu")
    assert.equal(shown?.token, "test")
    assert.ok(shown?.interactionState?.accessKey)
    assert.ok(Reflect.get(shown!, "conversation"))
    const choice = recoveryBot(open(), { applicationReplyMiddleware })
    await choice.send("quoted", 102, {
      reply_to_message: { message_id: 100, text: secret },
      quote: { text: secret },
    })
    await choice.send("external", 103, {
      external_reply: { chat: { id: 201 }, message_id: 100 },
      quote: { text: secret },
    })
    assert.deepEqual(await open().read(key), shown)
    await choice.send("Заявки", 104)
    assert.deepEqual(choice.texts(), ["Заявки:"])
    const final = await open().read(key)
    for (const name of ["passwordResetScreen", "awaitingPasswordMenuReset"])
      assert.ok(!Object.hasOwn(final!, name))
    assert.ok(!Object.hasOwn(final!.interactionState!, "pendingRecovery"))
    assert.deepEqual(final?.quizAnswers, { preserved: { answer: "yes" } })
    const rows = await collection.find({}).toArray()
    assert.deepEqual(rows.map((row) => row.key).sort(), [
      key,
      "password-input/201/100",
      "password-input/201/101",
    ])
    assert.equal(
      JSON.stringify([
        rows,
        seen,
        logs,
        ...[failed, displayed, choice].map((b) => [b.auth, b.telegram.calls]),
      ]).includes(secret),
      false
    )
  })

  it("distinguishes a failed read from a released read and preserves the next chat update", async (t) => {
    assert.ok(connection)
    const collection = getSessions(connection)
    const open = () =>
      new MongoStorage.MongoDBAdapter<SessionData>({ collection })
    const keep = setInterval(() => undefined, 100)
    t.after(() => clearInterval(keep))
    t.mock.method(console, "error", () => undefined)
    t.mock.method(console, "warn", () => undefined)
    for (const mode of ["reject", "read", "threads", "auth"]) {
      await collection.deleteMany({})
      const base = open()
      const { adapter, operations } = traceStorage(open())
      const wait = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      async function delay() {
        started.resolve()
        await wait.promise
      }
      if (mode === "reject" || mode === "read") {
        const read = adapter.read.bind(adapter)
        adapter.read = async (k) => {
          const data = await read(k)
          if (k === key) {
            if (mode === "reject") throw new Error("read failed")
            await delay()
          }
          return data
        }
      }
      const slow = recoveryBot(adapter, {
        updateTimeoutMs: 250,
        applicationReplyMiddleware: createApplicationMessageReplyMiddleware({
          listThreads: async () => {
            if (mode === "threads") await delay()
            return noThreads
          },
        }),
        authMiddleware: async (ctx, next) => {
          if (mode === "auth") await delay()
          ctx.session.user = makeUser()
          await next()
        },
      })
      if (mode === "reject") {
        await assert.rejects(
          slow.bot.handleUpdate(foreignUpdate(1, false, false, true))
        )
        assert.equal(await base.read(key), undefined)
        assert.deepEqual(operations, ["read session"])
        assert.equal(slow.telegram.calls.length, 0)
        continue
      }
      if (mode === "read")
        await recoveryBot(open(), { conversationVersion: 23 }).send("/menu", 1)
      else
        await base.write(key, {
          ...sessionInit(24),
          awaitingPasswordMenuReset: true,
        })
      const first =
        mode === "read"
          ? slow.bot.handleUpdate(foreignUpdate(2, false, false, true))
          : slow.send("old", 2)
      await started.promise
      const other = messageUpdate("/menu", {
        updateId: 3,
        chat: { id: 202, type: "private", first_name: "Other" },
      })
      if (mode === "read") {
        await slow.bot.handleUpdate(other)
        assert.ok(await base.read("101/202"))
      }
      await first
      const newer = recoveryBot(open())
      await newer.send("/menu", 4)
      assert.deepEqual(
        newer.texts(),
        mode === "read"
          ? [BOT_TEXTS.RECOVERY_STUCK, "Основное меню:"]
          : ["Основное меню:"]
      )
      const before = await open().read(key)
      const count = slow.telegram.calls.length
      const writes = operations.filter((op) => op === "write session").length
      wait.resolve()
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.equal(slow.telegram.calls.length, count)
      assert.deepEqual(
        slow.telegram
          .byMethod("sendMessage")
          .filter((c) => c.payload.chat_id === 201),
        []
      )
      assert.equal(
        operations.filter((op) => op === "write session").length,
        writes
      )
      assert.deepEqual(await open().read(key), before)
    }
  })


  it("uses one read without saving ignored updates across Mongo adapters", async () => {
    assert.ok(connection)
    const collection = getSessions(connection)
    await collection.deleteMany({})
    await checkIgnoredUpdates(() => new MongoStorage.MongoDBAdapter<SessionData>({ collection }))
  })

  it("recovers incompatible conversation history across Mongo adapter instances", async () => {
    assert.ok(connection)
    const collection = getSessions(connection)
    await collection.deleteMany({})
    const authMiddleware: MiddlewareFn<MyContext> = async (ctx, next) => {
      const user = makeUser({ roles: [ROLES.USER] })
      Object.assign(ctx.session, { token: "test-token", user })
      await next()
    }
    const botConfig: BotConfig<MyContext> = {
      botInfo: {
        id: 123,
        is_bot: true,
        first_name: "DOM Test Bot",
        username: "PsyDom_Tbilisi_Test_bot",
        can_join_groups: true,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
      },
    }
    const firstAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection,
    })
    const first = createDomBot({
      token: "123:test-token",
      botConfig,
      sessionStorage: firstAdapter,
      authMiddleware,
      conversationVersion: 1,
    })
    installTelegramApiRecorder(first)
    await first.handleUpdate(messageUpdate("/menu"))

    const beforeRecovery = await firstAdapter.read("101/201")
    assert.ok(beforeRecovery)
    Object.assign(beforeRecovery, {
      menuDeepLink: { goTo: MENU_ITEM_TYPES.THERAPY_REQUESTS_NEW },
    })
    await firstAdapter.write("101/201", beforeRecovery)

    const secondAdapter = new MongoStorage.MongoDBAdapter<SessionData>({
      collection,
    })
    const second = createDomBot({
      token: "123:test-token",
      botConfig,
      sessionStorage: secondAdapter,
      authMiddleware,
      conversationVersion: 2,
    })
    const telegram = installTelegramApiRecorder(second)
    await second.handleUpdate(messageUpdate("stale answer", { updateId: 2 }))

    assert.equal(
      telegram.byMethod("sendMessage")[0].payload.text,
      BOT_TEXTS.RECOVERY_RELEASE_INTERRUPTED
    )
    const saved = await secondAdapter.read("101/201")
    assert.equal(saved?.interactionState?.conversationVersion, 2)
    assert.equal(saved?.interactionState?.pendingRecovery, undefined)
    assert.equal(Object.hasOwn(saved || {}, "menuDeepLink"), false)
    assert.equal(
      Object.hasOwn(saved?.interactionState || {}, "pendingRecovery"),
      false
    )
  })
})
