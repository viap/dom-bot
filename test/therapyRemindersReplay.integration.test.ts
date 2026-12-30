import assert from "node:assert/strict"
import { it } from "node:test"
import mongoose from "mongoose"
import { AxiosError } from "axios"
import { MongoDBAdapter } from "@grammyjs/storage-mongodb"
import { createDomBot } from "@/createDomBot"
import { ROLES } from "@/common/enums/roles"
import type { SessionData } from "@/common/types/sessionData"
import type { getSessions } from "@/services/db/connectDB"
import { getReminderIntegrationConfig } from "./helpers/mongo"
import { withMockedApiClient } from "./helpers/apiClientMock"
import {
  makeClient,
  makePsychologist,
  makeTherapyRequest,
  makeUser,
} from "./helpers/fixtures"
import {
  entryId,
  instant,
  ownerId,
  requestId,
  userId,
  version,
} from "./helpers/courseApi"
import {
  courseReplyButton,
  installTelegramApiRecorder,
  messageUpdate,
  recordedReplyScreen,
} from "./helpers/telegram"

for (const scenario of ["repeat", "assignment-changed", "access-lost"] as const)
  it(
    "Mongo restart preserves the original acceptance input and privacy: " +
      scenario,
    async (t) => {
      const config = getReminderIntegrationConfig()
      if (!config) return t.skip("Isolated reminder MongoDB is required")
      const connect = () =>
        mongoose
          .createConnection(config.url, {
            dbName: config.dbName,
            serverSelectionTimeoutMS: 3000,
          })
          .asPromise()
      let connection = await connect()
      t.after(async () => {
        try {
          await collection().drop()
        } finally {
          await connection.close()
        }
      })
      const collectionName =
        "therapy_reminder_replay_" + new mongoose.Types.ObjectId().toHexString()
      const collection = () => {
        assert.ok(connection.db)
        return connection.db.collection(collectionName) as ReturnType<
          typeof getSessions
        >
      }
      const profile = makePsychologist({ _id: ownerId })
      const privateText = "REMINDER_PRIVATE_REQUEST_CANARY"
      const original = {
        ...makeTherapyRequest({
          _id: requestId,
          psychologist: profile,
          descr: privateText,
          accepted: false,
        }),
        assignmentRevision: 7,
        assignedAt: instant,
        waitingForClientAt: null,
        canMarkWaiting: true,
        status: "pending",
        clientEntryId: null as string | null,
        psychologistId: ownerId,
        therapyRequestId: requestId,
        allowedActions: ["archive"],
        expectedVersion: version,
        acceptancePending: false,
      }
      let current = structuredClone(original)
      let authorized = true
      const client = {
        ...makeClient({ user: makeUser({ _id: userId }) }),
        sessions: [],
        clientEntryId: entryId,
        psychologistId: ownerId,
        therapyRequestId: requestId,
        therapyRequest: { _id: requestId, createdAt: instant },
        status: "active",
        allowedActions: ["archive"],
        expectedVersion: version,
        personHours: 0,
      }
      const previousUrl = process.env.API_URL
      process.env.API_URL = "http://reminders.test"
      const bodies: unknown[] = []
      const mock = withMockedApiClient((config) => {
        assert.ok(config.url)
        const path = new URL(config.url).pathname
        if (path.startsWith("/application-messages"))
          return { status: 200, data: { threads: [] } }
        if (config.method === "post") {
          assert.equal(path, `/therapy-requests/${requestId}/accept`)
          bodies.push(JSON.parse(config.data))
          current = {
            ...current,
            accepted: true,
            status: "accepted",
            clientEntryId: entryId,
          }
          if (bodies.length === 1)
            throw new AxiosError(
              "Synthetic lost acknowledgement",
              "ETIMEDOUT",
              config
            )
          return { status: 201, data: true }
        }
        if (path === `/psychologists/me/clients/${entryId}`)
          return { status: 200, data: structuredClone(client) }
        if (path === "/therapy-requests/psychologist/me")
          return { status: 200, data: [structuredClone(current)] }
        assert.equal(path, `/therapy-requests/${requestId}`)
        return { status: 200, data: structuredClone(current) }
      })
      t.after(() => {
        mock.restore()
        if (previousUrl === undefined) delete process.env.API_URL
        else process.env.API_URL = previousUrl
      })
      const create = () =>
        createDomBot({
          token: "123:synthetic",
          sessionStorage: new MongoDBAdapter<SessionData>({
            collection: collection(),
          }),
          botConfig: {
            botInfo: {
              id: 123,
              is_bot: true,
              first_name: "Synthetic",
              username: "synthetic_bot",
              can_join_groups: false,
              can_read_all_group_messages: false,
              supports_inline_queries: false,
            },
          },
          authMiddleware: async (ctx, next) => {
            ctx.session.token = "FRESH_TOKEN_" + ctx.update.update_id
            ctx.session.user = makeUser({
              _id: "9".repeat(24),
              roles: authorized ? [ROLES.PSYCHOLOGIST] : [ROLES.USER],
            })
            if (authorized) ctx.session.psychologist = profile
            else delete ctx.session.psychologist
            await next()
          },
        })
      let updateId = 0
      let bot = create()
      let telegram = installTelegramApiRecorder(bot)
      const screen = () => recordedReplyScreen(telegram.byMethod("sendMessage"))
      const send = (text: string) =>
        bot.handleUpdate(messageUpdate(text, { updateId: ++updateId }))
      const click = (action: string) =>
        send(courseReplyButton(screen(), action))
      for (const text of ["/menu", "Мои заявки", "Новые заявки"])
        await send(text)
      await click("row0")
      await click("action0")
      assert.equal(bodies.length, 1)
      assert.doesNotMatch(screen().text, /Заявка принята\./)
      const repeat = courseReplyButton(screen(), "repeat")
      const previousMessageId = screen().id
      await connection.close()
      connection = await connect()
      if (scenario === "assignment-changed")
        current = { ...current, assignmentRevision: 9 }
      if (scenario === "access-lost") authorized = false
      bot = create()
      telegram = installTelegramApiRecorder(bot, {
        initialMessageId: previousMessageId,
      })
      await send(repeat)
      assert.equal(bodies.length, scenario === "repeat" ? 2 : 1)
      assert.deepEqual(bodies[0], {
        expectedAssignmentRevision: 7,
        expectedCourseVersion: version,
        expectedOwner: ownerId,
        context: "personal",
      })
      if (scenario === "repeat") {
        assert.deepEqual(bodies[0], bodies[1])
        assert.deepEqual(
          screen().items.map((button) => button.text),
          ["Добавить сессию", "Перейти к клиенту"]
        )
        const writes = mock.calls.filter((call) => call.method === "post")
        assert.notDeepEqual(writes[0].headers, writes[1].headers)
      } else {
        assert.doesNotMatch(JSON.stringify(telegram.calls), /Заявка принята\./)
      }
      await send("/start")
      const storage = new MongoDBAdapter<SessionData>({
        collection: collection(),
      })
      assert.doesNotMatch(
        JSON.stringify(await storage.read("101/201")),
        new RegExp(privateText)
      )
    }
  )
