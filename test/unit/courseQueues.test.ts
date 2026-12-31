import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"
import { AxiosError, type InternalAxiosRequestConfig } from "axios"
import { GrammyError, type InlineKeyboard } from "grammy"
import { calculateSessionCommission } from "@/conversations/therapySessions/add"
import { createDomBot } from "@/createDomBot"
import { CURRENCIES } from "@/common/enums/currencies"
import { ROLES } from "@/common/enums/roles"
import type { SessionData } from "@/common/types/sessionData"
import type { RequestManagement } from "@/common/dto/therapyRequest.dto"
import { getLocalDateString } from "@/common/utils/getLocalDateString"
import { getLocalTimeString } from "@/common/utils/getLocalTimeString"
import { parseRuDate } from "@/common/utils/parseRuDate"
import type { AddTherapySessionDto } from "@/api/dto/addTherapySession.dto"
import { CloningSessionStorage } from "../helpers/cloningSessionStorage"
import {
  entryId,
  instant,
  ownerId,
  rejectHttp,
  receipt,
  requestId,
  userId,
  version,
} from "../helpers/courseApi"
import { withMockedApiClient } from "../helpers/apiClientMock"
import {
  makeClient,
  makePsychologist,
  makeTherapyRequest,
  makeTherapySession,
  makeUser,
} from "../helpers/fixtures"
import {
  callbackUpdate,
  courseReplyButton,
  installTelegramApiRecorder,
  messageUpdate,
  recordedReplyScreen,
} from "../helpers/telegram"

const second = "a" + entryId.slice(1)
const otherOwner = "0" + ownerId.slice(1)
const altVersion = "1".repeat(64)
const profile = makePsychologist({ _id: ownerId })
const ok = (data: unknown) => ({ status: 200, data })
const archiveComment = "PRIVATE_ARCHIVE [comment]_!"
const olderComment = "PRIVATE_HISTORY"
const clientsPath = "/psychologists/me/clients"
const pairSessionsPath =
  "/therapy-sessions/psychologist/me/client/" + userId.toLowerCase()
const apiReceiptDate = "2026-12-01T10:00:00.000Z"
const history = [
  { action: "archive", at: instant, by: userId, comment: olderComment },
  { action: "restore", at: instant, by: userId },
  { action: "archive", at: instant, by: userId, comment: archiveComment },
]
const archive = {
  archivedAt: instant,
  archivedBy: userId,
  comment: archiveComment,
}
const user = makeUser({ _id: userId, name: "Синтетический клиент" })

function card(id: string, status: "active" | "archived" = "active") {
  return {
    ...makeClient({
      user,
      descr: id === second ? "Вторая карточка" : "Первая карточка",
    }),
    clientEntryId: id,
    psychologistId: ownerId.toLowerCase(),
    therapyRequestId: null,
    status,
    transitionedAt: status === "archived" ? instant : null,
    allowedActions: [status === "archived" ? "restore" : "archive"],
    expectedVersion: version,
    acceptancePending: false,
    ...(status === "archived" && { history, archive }),
    sessions: [],
    personHours: 0,
  }
}

function request(
  id = requestId,
  status: "pending" | "accepted" | "archived" = "pending",
  own = true
) {
  return {
    ...makeTherapyRequest({
      _id: id,
      name: "Тестовая заявка",
      createdAt: instant,
      accepted: status === "accepted",
      psychologist: own ? profile : null,
    }),
    status,
    clientEntryId: status === "accepted" ? entryId : null,
    psychologistId: own ? ownerId : null,
    therapyRequestId: id,
    transitionedAt: status === "archived" ? instant : null,
    allowedActions: [status === "archived" ? "restore" : "archive"],
    expectedVersion: version,
    ...(status === "archived" && { history, archive }),
  }
}

function harness(
  t: TestContext,
  route: (
    config: InternalAxiosRequestConfig,
    path: string
  ) => { status: number; data: unknown },
  roles = [ROLES.PSYCHOLOGIST],
  telegramOptions?: Parameters<typeof installTelegramApiRecorder>[1] & {
    updateTimeoutMs?: number
  }
) {
  const previous = process.env.API_URL
  process.env.API_URL = "http://stage4c.test"
  const api = withMockedApiClient((config) => {
    const path = new URL(config.url!).pathname
    if (path.startsWith("/application-messages")) return ok({ threads: [] })
    return route(config, path)
  })
  t.after(() => {
    api.restore()
    if (previous === undefined) delete process.env.API_URL
    else process.env.API_URL = previous
  })
  const storage = new CloningSessionStorage<SessionData>()
  let updateId = 0
  const actor = { roles, profile: true }
  const bot = createDomBot({
    token: "123:test",
    sessionStorage: storage,
    updateTimeoutMs: telegramOptions?.updateTimeoutMs,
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
      ctx.session.token = "BEARER_FOR_" + ctx.update.update_id
      ctx.session.user = makeUser({ _id: "9".repeat(24), roles: actor.roles })
      if (actor.profile && actor.roles.includes(ROLES.PSYCHOLOGIST))
        ctx.session.psychologist = profile
      else delete ctx.session.psychologist
      await next()
    },
  })
  const telegram = installTelegramApiRecorder(bot, telegramOptions)
  const messages = () => telegram.byMethod("sendMessage")
  const screen = (id?: number) => recordedReplyScreen(messages(), id)
  return {
    bot,
    send: async (...texts: string[]) => {
      for (const text of texts)
        await bot.handleUpdate(messageUpdate(text, { updateId: ++updateId }))
    },
    click: async (action: string, messageId = screen().id) =>
      bot.handleUpdate(
        messageUpdate(courseReplyButton(screen(messageId), action), {
          updateId: ++updateId,
        })
      ),
    legacyClick: async (action: string, messageId = screen().id) =>
      bot.handleUpdate(
        callbackUpdate("course:" + action, { messageId, updateId: ++updateId })
      ),
    clickReminder: async (route: "p" | "m", id: string, revision: number) =>
      bot.handleUpdate(
        callbackUpdate(JSON.stringify({ tr: [route, id, revision] }), {
          messageId: screen().id,
          updateId: ++updateId,
        })
      ),
    clickAssignment: async (id: string, revision: number) =>
      bot.handleUpdate(
        callbackUpdate(JSON.stringify({ requestCard: [id, revision] }), {
          messageId: screen().id,
          updateId: ++updateId,
        })
      ),
    pickPastDate: async () =>
      bot.handleUpdate(
        callbackUpdate("n_2025-12-01_0", {
          messageId: screen().id,
          updateId: ++updateId,
        })
      ),
    screen,
    sentMessages: messages,
    allCalls: () => JSON.stringify(telegram.calls),
    deletedMessages: () =>
      telegram
        .byMethod("deleteMessage")
        .map(({ payload }) => payload.message_id),
    editedMessages: () =>
      telegram.byMethod("editMessageText").map(({ payload }) => payload),
    messages: () =>
      messages()
        .map((x) => x.payload.text)
        .join("\n"),
    calls: () =>
      api.calls.filter((x) => !x.url?.includes("/application-messages")),
    writes: () =>
      api.calls.filter(
        (x) => x.method !== "get" && !x.url?.includes("/application-messages")
      ),
    actor,
    storage,
  }
}

describe(
  "general therapy requests for bot administrators",
  { timeout: 10000 },
  () => {
    const generalPath = "/therapy-requests"
    function websiteRequest(accepted = false) {
      const row = {
        _id: requestId,
        name: "Передача с сайта",
        psychologist: { _id: otherOwner },
        createdAt: instant,
        status: accepted ? "accepted" : "pending",
        accepted,
        clientEntryId: accepted ? entryId : null,
      }
      return {
        row: accepted
          ? { ...row, expectedVersion: version, allowedActions: ["archive"] }
          : { ...row, allowedActions: [] },
        detail: {
          ...row,
          therapyRequestId: requestId,
          psychologistId: otherOwner,
          expectedVersion: version,
          allowedActions: accepted ? ["archive"] : [],
          contacts: [],
        },
        broken: {
          ...row,
          caseCode: "REQUEST_LINK_INVALID",
          allowedActions: [],
          contacts: [],
        },
      }
    }

    for (const roles of [[ROLES.ADMIN], [ROLES.ADMIN, ROLES.PSYCHOLOGIST]]) {
      for (const accepted of [false, true]) {
        it(
          "opens website requests in the general queue for " +
            roles +
            ", accepted=" +
            accepted,
          async (t) => {
            const { row, detail, broken } = websiteRequest(accepted)
            let damaged = false
            const h = harness(
              t,
              (c, path) => {
                if (path === generalPath) {
                  assert.deepEqual(c.params, { accepted })
                  return ok([row])
                }
                assert.equal(path, generalPath + "/" + requestId)
                return ok(damaged ? broken : detail)
              },
              roles
            )
            await h.send(
              "/menu",
              "Заявки",
              accepted ? "Принятые заявки" : "Новые заявки"
            )
            const label = h.screen().items[0].text
            assert.match(label, /^Передача с сайта · заявка /)
            await h.click("row0")
            assert.match(h.screen().text, /Имя: Передача с сайта/)
            assert.deepEqual(
              h.screen().items.map((b) => b.text),
              accepted ? ["В архив"] : []
            )
            damaged = true
            await h.click("back")
            assert.equal(h.screen().items[0].text, label)
            await h.click("row0")
            assert.match(h.screen().text, /Требуется проверка администратором/)
            assert.deepEqual(h.screen().items, [])
            assert.deepEqual(h.writes(), [])
          }
        )
      }
    }

    for (const state of ["read-only", "broken"]) {
      it(
        "rejects a stale ordinary delete button after a " + state + " reread",
        async (t) => {
          const { detail, broken } = websiteRequest()
          const ordinary = { ...detail, allowedActions: ["archive"] }
          let reads = 0
          const h = harness(
            t,
            (_c, path) => {
              if (path === generalPath) return ok([ordinary])
              assert.equal(path, generalPath + "/" + requestId)
              if (++reads === 1) return ok(ordinary)
              return ok(state === "broken" ? broken : detail)
            },
            [ROLES.ADMIN]
          )
          await h.send("/menu", "Заявки", "Новые заявки")
          await h.click("row0")
          const remove = h
            .screen()
            .items.find((b) => b.text.startsWith("Удалить заявку"))
          assert.ok(remove)
          await h.send(remove.text)
          assert.ok(reads >= 2)
          assert.match(h.messages(), /Действие больше не доступно/)
          assert.deepEqual(h.writes(), [])
        }
      )
    }

    for (const change of [
      "owner",
      "entry",
      "status",
      "id",
      "editor",
      "deleted",
      "forbidden",
    ]) {
      it(
        "does not use a link error to bypass " + change + " checks",
        async (t) => {
          const { row, broken } = websiteRequest(true)
          const h = harness(
            t,
            (c, path) => {
              if (path === generalPath) return ok([row])
              if (change === "deleted" || change === "forbidden")
                return rejectHttp(c, change === "deleted" ? 404 : 403, {})
              return ok({
                ...broken,
                descr: "PRIVATE_CARD",
                ...(change === "owner" && { psychologist: { _id: ownerId } }),
                ...(change === "entry" && { clientEntryId: second }),
                ...(change === "status" && { status: "archived" }),
                ...(change === "id" && { _id: second }),
              })
            },
            [change === "editor" ? ROLES.EDITOR : ROLES.ADMIN]
          )
          await h.send("/menu", "Заявки", "Принятые заявки")
          await h.click("row0")
          assert.doesNotMatch(h.messages(), /PRIVATE|Требуется проверка/)
          assert.match(
            h.screen().text,
            /устарел|архив|загрузить карточку|не найдена|ограничен/
          )
          assert.deepEqual(h.writes(), [])
        }
      )
    }

    for (const name of [undefined, "", "  ", 42]) {
      it(
        "keeps the display name out of description edits, name=" +
          JSON.stringify(name),
        async (t) => {
          const unnamed = { ...request(), name }
          const h = harness(
            t,
            (_c, path) =>
              ok(
                path === generalPath
                  ? [{ ...unnamed, name: "Без имени" }]
                  : unnamed
              ),
            [ROLES.ADMIN]
          )
          await h.send("/menu", "Заявки", "Новые заявки")
          await h.click("row0")
          assert.match(h.screen().text, /Имя: Без имени/)
          await h.send("Редактировать заявку", "запрос >", "Новое описание")
          assert.deepEqual(
            h.writes().map(({ method, data }) => [method, data]),
            [["put", { descr: "Новое описание" }]]
          )
        }
      )

      it(
        "finds and opens the unnamed and neighbouring requests by ID, name=" +
          JSON.stringify(name),
        async (t) => {
          const ordinary = request()
          const unnamed = { ...request(second), name }
          const h = harness(
            t,
            (_c, path) => {
              if (path === generalPath) return ok([ordinary, unnamed])
              return ok(
                path === generalPath + "/" + second ? unnamed : ordinary
              )
            },
            [ROLES.ADMIN]
          )
          await h.send("/menu", "Заявки", "Новые заявки")
          assert.equal(h.screen().items.length, 2)
          for (const [query, id] of [
            ["без имени", second],
            ["тестовая", requestId],
          ]) {
            await h.send(query)
            assert.equal(h.screen().items.length, 1)
            assert.ok(h.screen().items[0].text.toLowerCase().startsWith(query))
            await h.click("row0")
            assert.equal(
              new URL(h.calls().at(-1)!.url!).pathname,
              generalPath + "/" + id
            )
            assert.ok(
              h
                .screen()
                .text.toLowerCase()
                .includes("имя: " + query)
            )
            assert.ok(
              h.screen().items.some((b) => b.text === "Закрыть до принятия")
            )
            await h.click("back")
            await h.send("Очистить поиск")
          }
          assert.deepEqual(h.writes(), [])
        }
      )
    }
  }
)

const requestParts = (h: ReturnType<typeof harness>) =>
  h
    .sentMessages()
    .filter(({ payload }) => /^Запрос(:| · )/.test(String(payload.text)))

describe("full therapy request text", { timeout: 10000 }, () => {
  for (const length of [700, 701, 1000]) {
    it(`shows all ${length} characters in the request and linked client cards`, async (t) => {
      const descr = "я".repeat(length - 6) + " конец"
      const row = { ...request(), descr }
      const client = {
        ...card(entryId),
        therapyRequest: row,
        therapyRequestId: requestId,
        descr: "д".repeat(701),
      }
      const h = harness(t, (_, path) => {
        if (path.endsWith("/me")) return ok([row])
        if (path.endsWith("/clients")) return ok([client])
        return ok(path.endsWith(requestId) ? row : client)
      })
      await h.send("/menu", "Мои заявки", "Новые заявки")
      await h.click("row0")
      assert.ok(h.screen().text.includes("Запрос: " + descr))
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      await h.click("row0")
      assert.ok(h.screen().text.includes("Запрос: " + descr))
      assert.ok(h.screen().text.includes("Описание: " + "д".repeat(700) + "…"))
      assert.equal(requestParts(h).length, 0)
    })
  }

  it("counts the escaped heading and separator at 4096 and 4097, then reloads a short request", async (t) => {
    const row = { ...request(), name: "Имя [тест]", descr: "я" }
    const h = harness(t, (_, path) => ok(path.endsWith("/me") ? [row] : row))
    await h.send("/menu", "Мои заявки", "Новые заявки")
    await h.click("row0")
    row.descr += "я".repeat(4096 - h.screen().rawText.length)
    await h.click("back")
    await h.click("row0")
    assert.equal(h.screen().rawText.length, 4096)
    assert.equal(requestParts(h).length, 0)
    row.descr += "ю"
    await h.click("back")
    await h.click("row0")
    assert.equal(h.sentMessages().at(-2)!.payload.text, "Запрос:\n" + row.descr)
    assert.doesNotMatch(h.screen().text, /Запрос:/)
    assert.match(h.screen().text, /Статус:/)
    row.descr = "Снова короткий"
    await h.click("back")
    await h.click("row0")
    assert.match(h.screen().text, /Запрос: Снова короткий/)
    assert.equal(requestParts(h).length, 1)
  })

  it("leaves room for contacts even when a request placeholder would overflow", async (t) => {
    const contact = { network: "telegram", username: "abc" }
    const row = {
      ...request(),
      contacts: [contact],
      descr: undefined as string | undefined,
    }
    const h = harness(t, (_, path) => ok(path.endsWith("/me") ? [row] : row))
    await h.send("/menu", "Мои заявки", "Новые заявки")
    await h.click("row0")
    contact.username += "а".repeat(4096 - h.screen().rawText.length)
    row.descr = "Полный текст"
    await h.click("back")
    await h.click("row0")
    assert.equal(h.screen().rawText.length, 4096)
    assert.ok(h.screen().text.includes(contact.username))
    assert.equal(requestParts(h)[0]?.payload.text, "Запрос:\nПолный текст")
  })

  it("sends plain Unicode parts once before the WhatsApp card and its menu", async (t) => {
    const descr =
      "я".repeat(3998) + "🙂\n\n" + "*[текст]_!".repeat(500) + " конец"
    const row = {
      ...request(),
      descr,
      handoffSelection: { owner: ownerId.toLowerCase(), revision: 3 },
      directContact: {
        type: "phone",
        phoneE164: "+995555123456",
        whatsappAvailable: true,
      },
    }
    const h = harness(t, (_, path) => ok(path.endsWith("/me") ? [row] : row))
    await h.send("/menu")
    await h.clickAssignment(requestId, 3)
    const parts = requestParts(h)
    assert.equal(parts.length, 3)
    assert.deepEqual(h.sentMessages().slice(-5, -2), parts)
    const content = parts.map(({ payload }, i) => {
      const text = String(payload.text)
      const prefix = `Запрос · ${i + 1} из 3\n`
      assert.ok(text.startsWith(prefix))
      assert.ok(Array.from(text).length <= 4096)
      assert.equal(payload.parse_mode, undefined)
      assert.equal(payload.reply_markup, undefined)
      return text.slice(prefix.length)
    })
    assert.ok(content[1].startsWith("\n\n"))
    assert.equal(content.join(""), descr)
    const detail = h.sentMessages().at(-2)!.payload
    assert.doesNotMatch(String(detail.text), /Запрос|текст/)
    assert.equal(
      (detail.reply_markup as InlineKeyboard).inline_keyboard.length,
      1
    )
    assert.match(h.screen().text, /Действия с заявкой/)
    assert.ok(h.screen().items.some(({ text }) => text.startsWith("Принять")))
    await h.click("back")
    assert.equal(requestParts(h).length, 3)
    assert.equal(h.messages().match(/Действия с заявкой/g)?.length, 1)
    assert.equal(h.allCalls().match(/Открыть WhatsApp/g)?.length, 1)
  })

  it("stops before the action card when the second part fails", async (t) => {
    const row = { ...request(), descr: "ю".repeat(9000) }
    const h = harness(
      t,
      (_, path) => ok(path.endsWith("/me") ? [row] : row),
      undefined,
      {
        fail: ({ payload }) =>
          String(payload.text).startsWith("Запрос · 2 из")
            ? new Error("part failed")
            : undefined,
      }
    )
    await h.send("/menu", "Мои заявки", "Новые заявки")
    assert.equal(requestParts(h).length, 0)
    await assert.rejects(h.click("row0"), /part failed/)
    assert.equal(requestParts(h).length, 2)
    assert.doesNotMatch(h.allCalls(), /Принять заявку|Запрос · 3 из/)
  })

  for (const [delayedText, sentParts, failedDecline] of [
    ["⏳ Загрузка...", 0, false],
    ["Запрос · 1 из 2", 1, false],
    ["Запрос · 2 из 2", 2, false],
    ["*Статус*", 2, false],
    ["Запрос · 1 из 2", 3, true],
  ] as const) {
    const flow = failedDecline ? "after a failed decline" : "on opening"
    it(`stops after the watchdog releases a send containing ${delayedText} ${flow}`, async (t) => {
      const row = {
        ...request(),
        descr: "я".repeat(5000),
        handoffSelection: { owner: ownerId.toLowerCase(), revision: 3 },
        directContact: {
          type: "phone",
          phoneE164: "+995555123456",
          whatsappAvailable: true,
        },
      }
      const h = harness(
        t,
        (config, path) =>
          config.method === "post"
            ? rejectHttp(config, 503, {})
            : ok(path.endsWith("/me") ? [row] : row),
        undefined,
        { updateTimeoutMs: 150 }
      )
      await h.send("/menu", "Мои заявки", "Новые заявки")

      if (failedDecline) {
        await h.click("row0")
        await h.click("action1")
        assert.match(h.screen().text, /Вернуть администратору для выбора/)
      }

      // The watchdog timer is unref'd in production.
      const keepAlive = setInterval(() => undefined, 100)
      const response = Promise.withResolvers<void>()
      const finished = Promise.withResolvers<void>()
      t.after(() => {
        clearInterval(keepAlive)
        response.resolve()
      })
      const errors = t.mock.method(console, "error", () => undefined)
      t.mock.method(console, "warn", (message: string) => {
        if (message.startsWith("[updateWatchdog]")) finished.resolve()
      })
      let delayed = false
      h.bot.api.config.use(async (prev, method, payload, signal) => {
        const result = await prev(method, payload, signal)
        if (
          !delayed &&
          method === "sendMessage" &&
          "text" in payload &&
          String(payload.text).includes(delayedText)
        ) {
          delayed = true
          await response.promise
        }
        return result
      })

      await h.click("row0")
      if (failedDecline) assert.equal(h.writes().length, 1)
      assert.ok(delayed)
      assert.match(
        errors.mock.calls[0].arguments[0],
        /update released after timeout/
      )
      assert.equal(requestParts(h).length, sentParts)
      h.actor.roles = [ROLES.USER]
      await h.send("/menu")
      const count = h.sentMessages().length
      response.resolve()
      await finished.promise
      assert.equal(h.sentMessages().length, count)
      assert.equal(requestParts(h).length, sentParts)
      assert.equal(h.storage.read("101/201")?.courseDetailMessageId, undefined)
    })
  }

  it("keeps a changed request out of both history screens and the replay log", async (t) => {
    const row = { ...request(requestId, "archived"), descr: "ю".repeat(5000) }
    const h = harness(t, (_, path) =>
      ok(path.endsWith("/me") ? [{ ...row }] : { ...row })
    )
    await h.send("/menu", "Мои заявки", "Архив")
    assert.equal(requestParts(h).length, 0)
    await h.click("row0")
    assert.equal(requestParts(h).length, 2)
    row.descr = "HISTORYMARKER" + row.descr
    await h.click("history")
    await h.click("event0")
    assert.match(h.screen().text, /PRIVATE_HISTORY/)
    assert.equal(requestParts(h).length, 2)
    assert.doesNotMatch(h.messages(), /HISTORYMARKER/)
    assert.doesNotMatch(
      JSON.stringify(h.storage.read("101/201")),
      /HISTORYMARKER/
    )
  })

  it("does not send a long request after the selection changes", async (t) => {
    const row = { ...request(), descr: "з".repeat(5000) }
    const h = harness(t, (_, path) =>
      ok(path.endsWith("/me") ? [row] : { ...row, psychologistId: otherOwner })
    )
    await h.send("/menu", "Мои заявки", "Новые заявки")
    await h.click("row0")
    assert.match(h.screen().text, /Выбор устарел/)
    assert.equal(requestParts(h).length, 0)
    assert.doesNotMatch(h.messages(), /з{10}/)
  })
})

describe(
  "course queues through Telegram and API boundaries",
  { timeout: 10000 },
  () => {
    it("keeps duplicate card numbers after reorder and edits the exact second card", async (t) => {
      let reversed = false
      const h = harness(t, (c, path) => {
        if (c.method === "put") return ok(true)
        if (path.endsWith("/clients"))
          return ok(
            reversed
              ? [card(entryId), card(second)]
              : [card(second), card(entryId)]
          )
        return ok(card(path.split("/").at(-1)!))
      })
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      const list = h.screen()
      assert.deepEqual(
        list.buttons
          .slice(0, 2)
          .map((button) => button.text.split(" · ").at(-1)),
        ["№ 2", "№ 1"]
      )
      reversed = true
      await h.click("row1", list.id)
      const detail = h.screen()
      assert.match(detail.text, /Вторая карточка/)
      await h.legacyClick("row0", list.id)
      assert.equal(h.screen().id, detail.id)
      await h.click("action1", detail.id)
      await h.legacyClick("action1", detail.id)
      await h.send("Новое описание")
      assert.deepEqual(
        h.writes().map(({ url, data }) => [new URL(url!).pathname, data]),
        [["/psychologists/me/clients/" + second, { descr: "Новое описание" }]]
      )
      const reads = h
        .calls()
        .filter((c) => c.method === "get")
        .map((c) => new URL(c.url!).pathname)
      assert.deepEqual(
        new Set(reads),
        new Set([
          "/psychologists/me/clients",
          "/psychologists/me/clients/" + second,
        ])
      )
      assert.match(h.screen().text, /Список клиентов/)
      assert.deepEqual(
        h.screen().items.map(({ text }) => text.split(" · ").at(-1)),
        ["№ 1", "№ 2"]
      )
      assert.match(h.allCalls(), /Кнопка устарела/)
    })

    it("keeps both client views fresh and shows private history only on authorized selected screens", async (t) => {
      let archived = true
      const h = harness(t, (c, path) =>
        path.endsWith("/clients")
          ? ok(
              c.params?.status === "archived"
                ? archived
                  ? [
                      {
                        ...card(entryId, "archived"),
                        user: { ...user, archive },
                      },
                    ]
                  : []
                : archived
                ? []
                : [card(entryId)]
            )
          : ok(card(entryId, archived ? "archived" : "active"))
      )
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      assert.match(h.screen().text, /Список пуст/)
      await h.click("back")
      await h.send("Архив")
      assert.doesNotMatch(h.allCalls(), /PRIVATE_ARCHIVE|PRIVATE_HISTORY/)
      assert.doesNotMatch(
        JSON.stringify(h.storage.read("101/201")),
        /PRIVATE_ARCHIVE|PRIVATE_HISTORY/
      )
      const list = h.screen()
      assert.deepEqual(
        list.keyboard[0].map(({ text }) => text),
        ["Назад", "Основное меню"]
      )
      assert.equal(h.messages().match(/^Архив, 🔍:/gm)?.length, 1)
      await h.click("row0")
      const archivedCard = h.screen()
      assert.match(archivedCard.rawText, /:\r\n\r\n\*Имя\*:/)
      assert.match(archivedCard.rawText, /\*Статус\*: В архиве/)
      assert.match(
        archivedCard.rawText,
        /\r\n\r\n\*Дата архива\*:[^\r]+\r\n\*Комментарий\*:/
      )
      assert.ok(
        h.screen().items.some((button) => button.text === "Восстановить")
      )
      assert.ok(h.screen().text.includes(archiveComment))
      assert.ok(!h.screen().text.includes(olderComment))
      assert.ok(
        h
          .screen()
          .buttons.every((b) => !/PRIVATE|BEARER|[a-f0-9]{24}/i.test(b.text))
      )
      await h.click("history")
      const historyIndex = h.screen()
      assert.doesNotMatch(historyIndex.text, /PRIVATE_HISTORY/)
      await h.click("event0")
      const historyEvent = h.screen()
      assert.match(historyEvent.rawText, /\*Комментарий\*: PRIVATE\\_HISTORY/)
      await h.click("back")
      for (const id of [
        list.id,
        archivedCard.id,
        historyIndex.id,
        historyEvent.id,
      ])
        assert.ok(!h.deletedMessages().includes(id))
      const edits = new Map(
        h
          .editedMessages()
          .map(({ message_id, text }) => [message_id, String(text)])
      )
      assert.ok(!edits.has(list.id))
      assert.ok(!edits.has(historyIndex.id))
      assert.match(edits.get(archivedCard.id) ?? "", /\*Дата архива\*:/)
      assert.match(edits.get(historyEvent.id) ?? "", /\*Действие\*: В архив/)
      for (const content of edits.values())
        assert.doesNotMatch(content, /PRIVATE|Синтетический клиент/)
      await h.click("back")
      await h.click("back")
      assert.match(h.screen().text, /Архив/)
      await h.legacyClick("row0", list.id)
      archived = false
      await h.click("back")
      await h.send("Архив")
      assert.match(h.screen().text, /Список пуст/)
      await h.click("back")
      await h.send("Список клиентов")
      await h.click("row0")
      assert.match(h.screen().text, /Статус: В работе/)
      assert.doesNotMatch(h.screen().text, /PRIVATE|Восстановить/)
      const activeCard = h.screen()
      await h.send("/menu")
      assert.ok(!h.deletedMessages().includes(activeCard.id))
      assert.ok(
        !h
          .editedMessages()
          .some(({ message_id }) => message_id === activeCard.id)
      )
      assert.deepEqual(h.writes(), [])
      assert.deepEqual(
        h
          .calls()
          .filter((c) => c.url?.endsWith("/clients"))
          .map((c) => c.params),
        [
          {},
          { status: "archived" },
          { status: "archived" },
          { status: "archived" },
          {},
        ]
      )
    })

    it("closes the currently displayed card when access changes", async (t) => {
      const archivedCard = card(entryId, "archived")
      const h = harness(t, (_c, path) =>
        ok(
          path.endsWith("/clients")
            ? [{ ...archivedCard, user: { ...user, archive } }]
            : archivedCard
        )
      )
      await h.send("/menu", "Мои клиенты", "Архив")
      await h.click("row0")
      const detail = h.screen()
      assert.ok(detail.text.includes(archiveComment), detail.text)

      h.actor.roles = [ROLES.ACCOUNTANT]
      await h.send("/menu")
      assert.ok(h.deletedMessages().includes(detail.id))
      assert.doesNotMatch(h.screen().text, /PRIVATE_ARCHIVE/)
      assert.deepEqual(h.writes(), [])
    })

    for (const scenario of [
      "absent",
      "fallback",
      "restricted",
      "exhausted",
    ] as const) {
      it(
        "tracks protected Telegram cleanup by outcome: " + scenario,
        async (t) => {
          const archivedCard = card(entryId, "archived")
          const key = "101/201"
          let protectedId: number | undefined = undefined
          const h = harness(
            t,
            (_c, path) =>
              ok(
                structuredClone(
                  path === clientsPath ? [archivedCard] : archivedCard
                )
              ),
            [ROLES.PSYCHOLOGIST],
            {
              fail: ({ method, payload }) => {
                if (payload.message_id !== protectedId) return
                if (method !== "deleteMessage" && method !== "editMessageText")
                  return
                if (
                  method === "editMessageText" &&
                  scenario === "fallback" &&
                  payload.text === "Карточка закрыта."
                )
                  return
                if (scenario === "exhausted")
                  return new Error("PRIVATE_TELEGRAM_FAILURE")
                const reason =
                  scenario === "absent" && method === "deleteMessage"
                    ? "message to delete not found"
                    : method === "deleteMessage"
                    ? "message can't be deleted for everyone"
                    : "message can't be edited"
                return new GrammyError(
                  "synthetic rejection",
                  {
                    ok: false,
                    error_code: 400,
                    description: "Bad Request: " + reason,
                  },
                  method,
                  payload
                )
              },
            }
          )
          await h.send("/menu", "Мои клиенты", "Архив")
          await h.click("row0")
          protectedId = h.screen().id
          await h.click("back")
          assert.match(h.screen().text, /Архив/)
          assert.ok(h.deletedMessages().includes(protectedId))
          const read = () => h.storage.read(key)!
          if (scenario === "absent" || scenario === "fallback") {
            assert.equal(read().courseDetailCleanup, undefined)
            assert.equal(
              h
                .editedMessages()
                .some(
                  ({ message_id, text }) =>
                    message_id === protectedId && text === "Карточка закрыта."
                ),
              scenario === "fallback"
            )
            return
          }
          const flags = read().courseDetailCleanup!
          assert.equal(flags[0].messageId, protectedId)
          assert.equal(
            flags[0].status,
            scenario === "restricted" ? "restricted" : "retry"
          )
          if (scenario === "exhausted") {
            for (let retry = 0; retry < 2; retry++) {
              const stored = read()
              const pending = stored.courseDetailCleanup?.[0]
              assert.ok(pending?.status === "retry")
              pending.retryAt = 0
              h.storage.write(key, stored)
              await h.send("/menu")
            }
            assert.deepEqual(read().courseDetailCleanup, [
              { messageId: protectedId, attempts: 3, status: "exhausted" },
            ])
          }
          const attempts = h
            .deletedMessages()
            .filter((id) => id === protectedId).length
          await h.send("/menu", "/menu")
          assert.equal(
            h.deletedMessages().filter((id) => id === protectedId).length,
            attempts
          )
          assert.equal(read().courseDetailCleanup?.[0].messageId, protectedId)
        }
      )
    }

    it("retries multiple unresolved details without retaining their text or bypassing access recovery", async (t) => {
      const archivedCard = card(entryId, "archived")
      const failures = new Set<number>()
      const key = "101/201"
      const h = harness(
        t,
        (_c, path) =>
          ok(
            structuredClone(
              path === clientsPath ? [archivedCard] : archivedCard
            )
          ),
        [ROLES.PSYCHOLOGIST],
        {
          fail: ({ method, payload }) =>
            (method === "editMessageText" || method === "deleteMessage") &&
            failures.has(Number(payload.message_id))
              ? new Error("PRIVATE_TELEGRAM_TRANSPORT")
              : undefined,
        }
      )
      await h.send("/menu", "Мои клиенты", "Архив")
      await h.click("row0")
      const cardId = h.screen().id
      failures.add(cardId)
      await h.click("history")
      await h.click("event0")
      const eventId = h.screen().id
      failures.add(eventId)
      await h.click("back")
      await h.click("event0")
      const activeId = h.screen().id

      const stored = h.storage.read(key)!
      const queue = stored.courseDetailCleanup!
      assert.deepEqual(
        queue.map(({ messageId }) => messageId),
        [cardId, eventId]
      )
      assert.equal(stored.courseDetailMessageId, activeId)
      assert.doesNotMatch(JSON.stringify(queue), /PRIVATE|Комментарий/)
      for (const entry of queue) {
        assert.ok(entry.status === "retry")
        entry.retryAt = 0
      }
      h.storage.write(key, stored)
      failures.clear()
      h.actor.roles = [ROLES.ACCOUNTANT]
      // One eligible deferred attempt per update, plus the active detail on access reset.
      const before = h.deletedMessages().length
      await h.send("/menu")
      assert.deepEqual(h.deletedMessages().slice(before), [cardId, activeId])
      assert.deepEqual(
        h.storage
          .read(key)
          ?.courseDetailCleanup?.map(({ messageId }) => messageId),
        [eventId]
      )
      await h.send("/menu")
      assert.equal(h.deletedMessages().at(-1), eventId)
      assert.equal(h.storage.read(key)?.courseDetailCleanup, undefined)
      assert.doesNotMatch(h.screen().text, /PRIVATE/)
      assert.deepEqual(h.writes(), [])
    })

    for (const [roles, section, path] of [
      [[ROLES.PSYCHOLOGIST], "Мои заявки", "/therapy-requests/psychologist/me"],
      [[ROLES.ADMIN, ROLES.PSYCHOLOGIST], "Заявки", "/therapy-requests"],
    ] as const) {
      it(
        "uses the server filters for " +
          section +
          " and never substitutes a client route",
        async (t) => {
          const archivedId = "f" + requestId.slice(1)
          const h = harness(
            t,
            (c, url) => {
              if (url === path)
                return ok(
                  c.params.status
                    ? [
                        request(
                          archivedId,
                          "archived",
                          section === "Мои заявки"
                        ),
                      ]
                    : []
                )
              return ok(
                request(archivedId, "archived", section === "Мои заявки")
              )
            },
            [...roles]
          )
          await h.send("/menu", section, "Новые заявки")
          await h.click("back")
          await h.send("Принятые заявки")
          await h.click("back")
          await h.send("Архив")
          await h.click("row0")
          assert.match(h.screen().text, /В архиве/)
          assert.deepEqual(
            h.calls().map((c) => [new URL(c.url!).pathname, c.params]),
            [
              ...(section === "Заявки"
                ? [
                    [
                      "/therapy-requests/queues/attention",
                      { offset: 0, limit: 1 },
                    ],
                  ]
                : []),
              [path, { accepted: false }],
              [path, { accepted: true }],
              [path, { status: "archived" }],
              ["/therapy-requests/" + archivedId, undefined],
            ]
          )
        }
      )
    }

    it("opens the assigned card directly with both contacts", async (t) => {
      const handoffSelection = { owner: ownerId.toLowerCase(), revision: 3 }
      const row = { ...request(), handoffSelection }
      const linkedPath = "/therapy-requests/linked/" + requestId
      const h = harness(t, (config, path) => {
        if (path.endsWith("/me")) return ok([row])
        assert.equal(path, linkedPath)
        assert.deepEqual(config.params, handoffSelection)
        return ok({
          ...row,
          directContact: {
            type: "telegram",
            username: "other_channel",
            verified: false,
          },
          secondaryContact: {
            type: "phone",
            phoneE164: "+995555123456",
            whatsappAvailable: false,
          },
        })
      })
      await h.send("/menu")
      await h.clickAssignment(requestId, handoffSelection.revision)

      assert.deepEqual(
        h.calls().map(({ url }) => new URL(url!).pathname),
        [linkedPath]
      )
      const detail = h.sentMessages().at(-2)!.payload
      const text = String(detail.text)
      assert.match(text, /Тестовая заявка/)
      assert.match(text, /https:\/\/t\.me\/other_channel[\s\S]*995555123456/)
      assert.deepEqual(
        (detail.reply_markup as InlineKeyboard).inline_keyboard,
        [[{ text: "Открыть WhatsApp", url: "https://wa.me/995555123456" }]]
      )
      assert.ok(h.screen().items.some(({ text }) => text.startsWith("Принять")))
      await h.click("back")
      assert.match(h.screen().text, /Новые заявки/)
    })

    it("shows a linked legacy card without a request text or staff actions", async (t) => {
      const handoffSelection = { owner: ownerId.toLowerCase(), revision: 3 }
      const linkedPath = "/therapy-requests/linked/" + requestId
      const h = harness(
        t,
        (_config, path) => {
          assert.equal(path, linkedPath)
          return ok({
            ...request(),
            allowedActions: [],
            handoffSelection,
            descr: undefined,
            specialization: "Семейная терапия",
            directContact: {
              type: "telegram",
              username: "legacy_client",
              verified: true,
            },
          })
        },
        [ROLES.EDITOR, ROLES.PSYCHOLOGIST]
      )

      await h.send("/menu")
      await h.clickAssignment(requestId, handoffSelection.revision)

      assert.match(h.screen().text, /Заявитель не оставил комментарий/)
      assert.match(h.screen().text, /Семейная терапия/)
      assert.match(h.screen().text, /https:\/\/t\.me\/legacy_client/)
      assert.deepEqual(
        h.screen().items.map(({ text }) => text),
        [
          "Принять заявку",
          "Вернуть администратору",
          "Передать другому психологу",
        ]
      )
    })

    it("keeps a stale or revoked assignment button from showing a card", async (t) => {
      const linkedPath = "/therapy-requests/linked/" + requestId
      const h = harness(t, (config, path) => {
        assert.equal(path, linkedPath)
        assert.deepEqual(config.params, {
          owner: ownerId.toLowerCase(),
          revision: 2,
        })
        return rejectHttp(config, 409, {
          statusCode: 409,
          code: "handoff_changed",
        })
      })
      await h.send("/menu")
      await h.clickAssignment(requestId, 2)
      assert.match(h.screen().text, /Назначение изменилось/)
      assert.deepEqual(h.screen().items, [])
      assert.doesNotMatch(h.messages(), /Тестовая заявка|Открыть WhatsApp/)
    })

    it("TH-01: a retained accepted handoff keeps the psychologist's client and sessions readable", async (t) => {
      const handoffSelection = { owner: ownerId.toLowerCase(), revision: 3 }
      const accepted = { ...request(requestId, "accepted"), handoffSelection }
      const session = makeTherapySession({
        _id: "7".repeat(24),
        client: user,
        psychologist: profile,
        clientEntryId: entryId,
        descr: "Сохранённая синтетическая встреча",
        dateTime: Date.parse(instant),
      })
      // The API contract after application trash retains these therapy DTOs.
      const client = {
        ...card(entryId),
        therapyRequestId: requestId,
        personSessionCount: 1,
        therapyRequest: { _id: requestId, createdAt: instant },
        sessions: [{ _id: session._id, dateTime: session.dateTime }],
      }
      const h = harness(t, (config, path) => {
        if (path === "/therapy-requests/psychologist/me") return ok([accepted])
        if (path === "/therapy-requests/linked/" + requestId) {
          assert.deepEqual(config.params, handoffSelection)
          return ok(accepted)
        }
        if (path === clientsPath) return ok([client])
        if (path === clientsPath + "/" + entryId) return ok(client)
        if (path === pairSessionsPath) return ok(client.sessions)
        if (path === "/therapy-sessions/" + session._id) return ok(session)
        assert.fail("Unexpected request: " + path)
      })
      await h.send("/menu", "Мои заявки", "Принятые заявки")
      await h.click("row0")
      assert.match(h.screen().text, /Заявка принята: да/)
      assert.ok(
        h.screen().items.every(({ text }) => !text.startsWith("Принять"))
      )
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      await h.click("row0")
      assert.match(h.screen().text, /Сессии с клиентом: 1/)
      await h.click("action0")
      await h.click("row0")
      assert.match(h.messages(), /Сохранённая синтетическая встреча/)
      assert.deepEqual(h.writes(), [])
    })

    for (const [phoneFirst, whatsappAvailable] of [
      [true, true],
      [false, true],
      [false, false],
    ] as const) {
      it(`shows both linked contacts (phone first: ${phoneFirst}, WhatsApp: ${whatsappAvailable})`, async (t) => {
        const handoffSelection = { owner: ownerId, revision: 1 }
        const row = { ...request(), handoffSelection }
        const phone = {
          type: "phone",
          phoneE164: "+995555123456",
          whatsappAvailable,
        }
        const telegram = {
          type: "telegram",
          username: "other_channel",
          verified: false,
        }
        const h = harness(t, (_c, path) => {
          if (path.endsWith("/me")) return ok([row])
          assert.equal(path, "/therapy-requests/linked/" + requestId)
          return ok({
            ...row,
            directContact: phoneFirst ? phone : telegram,
            secondaryContact: phoneFirst ? telegram : phone,
          })
        })
        await h.send("/menu", "Мои заявки", "Новые заявки")
        await h.click("row0")

        const replies = h.sentMessages()
        const detail = replies.at(-2)!.payload
        const text = String(detail.text)
        const phonePosition = text.indexOf("995555123456")
        const telegramPosition = text.indexOf("https://t.me/other_channel")
        assert.ok(phonePosition >= 0 && telegramPosition >= 0)
        assert.equal(phonePosition < telegramPosition, phoneFirst)
        assert.deepEqual(
          (detail.reply_markup as InlineKeyboard).inline_keyboard,
          [[{ text: "Открыть WhatsApp", url: "https://wa.me/995555123456" }]]
        )
        assert.ok(
          h.screen().items.some(({ text }) => text.startsWith("Принять"))
        )

        await h.click("back")
        assert.match(h.screen().text, /Новые заявки/)
      })
    }

    for (const button of ["Принять", "Вернуть"] as const) {
      it(
        "uses a plain date on the request action and sends the current request on one press: " +
          button,
        async (t) => {
          const h = harness(t, (c, path) => {
            if (c.method === "post") return ok(true)
            return ok(path.endsWith("/me") ? [request()] : request())
          })
          await h.send("/menu", "Мои заявки", "Новые заявки")
          await h.click("row0")
          assert.deepEqual(
            h.screen().items.map(({ text }) => text),
            [
              "Принять заявку от 02.12.2026",
              "Вернуть администратору от 02.12.2026",
              "Передать другому психологу",
              "Закрыть до принятия",
            ]
          )
          await h.send(
            button === "Принять"
              ? "Принять заявку от 02.12.2026"
              : "Вернуть администратору от 02.12.2026"
          )
          assert.deepEqual(
            h.writes().map(({ url }) => new URL(url!).pathname),
            [
              "/therapy-requests/" +
                requestId +
                (button === "Принять" ? "/accept" : "/reject"),
            ]
          )
        }
      )
    }

    it("uses name and then time for matching dates before numbering identical labels", async (t) => {
      const ids = ["0", "1", "2"].map((start) => start + requestId.slice(1))
      const rows = [
        { ...request(), name: "Другой заявитель" },
        { ...request(ids[0]) },
        { ...request(ids[1]), createdAt: "2026-12-02T15:00:00.000Z" },
        { ...request(ids[2]) },
      ]
      const h = harness(t, (_c, path) =>
        ok(
          path.endsWith("/me")
            ? rows
            : rows.find(({ _id }) => path.endsWith(_id))
        )
      )
      await h.send("/menu", "Мои заявки", "Новые заявки")
      const matchingTime = getLocalTimeString(instant)
      const otherTime = getLocalTimeString(rows[2].createdAt)
      const actionLabels = [
        "02.12.2026 в " + matchingTime + " · Тестовая заявка · № 2",
        "02.12.2026 в " + otherTime + " · Тестовая заявка",
        "02.12.2026 в " + matchingTime + " · Тестовая заявка · № 1",
        "02.12.2026 · Другой заявитель",
      ]
      for (const [index, label] of actionLabels.entries()) {
        await h.click("row" + index)
        assert.equal(h.screen().items[0].text, "Принять заявку от " + label)
        assert.equal(
          h.screen().items[1].text,
          "Вернуть администратору от " + label
        )
        await h.click("back")
      }
      assert.equal(h.writes().length, 0)
    })

    it("uses the second exact request and rejects a new version after the same-date list is reordered", async (t) => {
      const secondRequest = "1" + requestId.slice(1)
      let reordered = false
      let movedVersion = false
      const h = harness(t, (_c, path) => {
        if (path.endsWith("/me"))
          return ok(
            reordered
              ? [request(), request(secondRequest)]
              : [request(secondRequest), request()]
          )
        return ok({
          ...request(path.split("/").at(-1)),
          ...(movedVersion ? { expectedVersion: altVersion } : {}),
        })
      })
      await h.send("/menu", "Мои заявки", "Новые заявки")
      assert.notEqual(h.screen().buttons[0].text, h.screen().buttons[1].text)
      reordered = true
      await h.click("row1")
      assert.match(h.screen().text, /Тестовая заявка/)
      movedVersion = true
      await h.click("action0")
      assert.match(h.messages(), /Версия карточки/)
      assert.deepEqual(
        new Set(
          h
            .calls()
            .filter((c) => !c.url?.endsWith("/me"))
            .map((c) => new URL(c.url!).pathname)
        ),
        new Set(["/therapy-requests/" + secondRequest])
      )
      assert.deepEqual(h.writes(), [])
    })

    for (const [kind, message] of [
      ["notFound", /не найдена/],
      ["forbidden", /Доступ.*ограничен/],
      ["transferred", /Назначение/],
      ["archived", /перемещена в архив/],
      ["version", /Версия карточки/],
    ] as const) {
      it("rejects a stale request after " + kind, async (t) => {
        let changed = false
        const h = harness(t, (c, path) => {
          if (path.endsWith("/me")) return ok([request()])
          if (!changed) return ok(request())
          if (kind === "notFound" || kind === "forbidden")
            return rejectHttp(c, kind === "notFound" ? 404 : 403, {
              message: "PRIVATE_API_DETAIL",
            })
          return ok({
            ...request(requestId, kind === "archived" ? "archived" : "pending"),
            ...(kind === "transferred" ? { psychologistId: otherOwner } : {}),
            ...(kind === "version" ? { expectedVersion: altVersion } : {}),
          })
        })
        await h.send("/menu", "Мои заявки", "Новые заявки")
        await h.click("row0")
        changed = true
        await h.click("action0")
        assert.match(h.messages(), message)
        assert.doesNotMatch(h.messages(), /PRIVATE_API_DETAIL|PRIVATE_ARCHIVE/)
        assert.deepEqual(h.writes(), [])
        assert.match(h.screen().text, /Новые заявки/)
      })
    }

    it("keeps Editor foreign accepted detail read-only and requires current access before displaying it", async (t) => {
      const editorArchive = {
        ...request(requestId, "archived"),
        allowedActions: [],
        accepted: true,
      }
      delete editorArchive.archive
      delete editorArchive.history
      const h = harness(
        t,
        (_c, path) =>
          ok(
            path === "/therapy-requests"
              ? [request(requestId, "archived")]
              : editorArchive
          ),
        [ROLES.EDITOR]
      )
      await h.send("/menu", "Заявки", "Архив")
      const queue = h.screen()
      await h.click("row0")
      assert.match(h.screen().text, /Заявка принята: да/)
      assert.doesNotMatch(h.screen().text, /PRIVATE|Доступные действия/)
      assert.deepEqual(
        h.screen().buttons.map((b) => b.text),
        ["Назад", "Основное меню"]
      )
      const detailId = h.screen().id
      h.actor.roles = [ROLES.ACCOUNTANT]
      const n = h.calls().length
      await h.legacyClick("row0", queue.id)
      assert.equal(h.calls().length, n)
      assert.deepEqual(h.writes(), [])
    })

    it("leaves personal queues closed when the psychologist profile is missing", async (t) => {
      const h = harness(t, () => {
        throw new Error("Unexpected queue read")
      })
      h.actor.profile = false
      await h.send("/menu", "Мои клиенты", "Архив")
      assert.equal(h.calls().length, 0)
    })

    it("paginates and searches the archived API array in order and keeps non-addressable rows read-only", async (t) => {
      const rows = Array.from({ length: 12 }, (_, i) => ({
        ...card(i.toString(16).padStart(24, "a"), "archived"),
        user: { ...user, name: "Клиент " + (i === 1 ? 11 : i) },
        ...(i === 10 && { clientEntryId: undefined }),
      }))
      const h = harness(t, (_c, path) => {
        assert.match(path, /\/clients$/)
        return ok(rows)
      })
      await h.send("/menu", "Мои клиенты", "Архив")
      assert.deepEqual(
        h
          .screen()
          .buttons.slice(0, 10)
          .map((b) => b.text),
        rows
          .slice(0, 10)
          .map(
            (row, index) =>
              row.user.name +
              " · ручная карточка" +
              (index === 1 ? " · № 1" : "")
          )
      )
      assert.match(h.screen().keyboard.at(-1)?.[0]?.text ?? "", />$/)
      await h.click("next")
      assert.match(h.screen().buttons[0].text, /Клиент 10.*недоступна/)
      assert.equal(
        h.screen().items[1].text,
        "Клиент 11 · ручная карточка · № 2"
      )
      await h.click("row0")
      assert.match(h.messages(), /проверка администратором/)
      await h.click("back")
      await h.send("кЛиЕнТ 11")
      assert.deepEqual(
        h.screen().items.map(({ text }) => text),
        [
          "Клиент 11 · ручная карточка · № 1",
          "Клиент 11 · ручная карточка · № 2",
        ]
      )
      await h.send("несуществующий клиент")
      assert.match(h.screen().text, /ничего не найдено/)
      assert.deepEqual(h.screen().items, [])
      await h.send("Очистить поиск")
      assert.equal(h.screen().items.length, 10)
      await h.click("next")
      await h.click("previous")
      assert.match(h.screen().items[0].text, /^Клиент 0/)
      await h.click("root")
      assert.match(h.screen().text, /^Основное меню/)

      for (const call of h.calls())
        assert.deepEqual(call.params, { status: "archived" })
    })

    it("keeps a card named like a navigation button selectable", async (t) => {
      const namedLikeBack = {
        ...card(entryId),
        user: { ...user, name: "Назад" },
      }
      const h = harness(t, (_request, path) =>
        ok(path === clientsPath ? [namedLikeBack] : namedLikeBack)
      )
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      assert.equal(h.screen().keyboard[0][0].text, "Назад")
      assert.equal(h.screen().items[0].text, "Назад · карточка")
      await h.click("row0")
      assert.match(h.screen().text, /Первая карточка/)
      await h.click("back")
      assert.match(h.screen().text, /Список клиентов/)
    })

    it("distinguishes a client named 2 > from the central pagination button", async (t) => {
      const namedLikePage = {
        ...card(entryId),
        user: { ...user, name: "2 >" },
      }
      const rows = Array.from({ length: 10 }, (_, i) => ({
        ...card(i.toString(16).padStart(24, "b")),
        user: { ...user, name: "Клиент " + (i + 1) },
      }))
      const h = harness(t, (_request, path) => {
        if (path === clientsPath) return ok([...rows, namedLikePage])
        assert.equal(path, clientsPath + "/" + entryId)
        return ok(namedLikePage)
      })
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      assert.equal(h.screen().items[0].text, "2 > · карточка")
      assert.equal(h.screen().keyboard.at(-1)?.[0]?.text, "2 >")
      await h.send("2 >")
      assert.equal(h.screen().items[0].text, "Клиент 1")
      assert.equal(h.screen().keyboard.at(-1)?.[0]?.text, "< 1")
      await h.send("< 1", "2 > · карточка")
      assert.match(h.screen().text, /Имя: 2 >/)
    })

    it("places Archive last in My Clients and deletes only the selected manual card", async (t) => {
      const h = harness(t, (c, path) =>
        ok(
          c.method === "delete"
            ? true
            : path === clientsPath
            ? [card(entryId), card(second)]
            : card(path.split("/").at(-1)!)
        )
      )
      await h.send("/menu", "Мои клиенты")
      assert.deepEqual(
        h.screen().items.map(({ text }) => text),
        ["Список клиентов", "Добавить клиента", "Статистика", "Архив"]
      )
      await h.send("Список клиентов")
      await h.click("row0")
      assert.match(h.screen().text, /Вторая карточка/)
      assert.ok(
        h.screen().items.some(({ text }) => text === "Удалить карточку")
      )
      await h.send("Удалить карточку")
      assert.deepEqual(
        h.writes().map(({ method, url }) => [method, new URL(url!).pathname]),
        [["delete", clientsPath + "/" + second]]
      )
    })

    it("uses the request date on the admin delete button and checks the selected request", async (t) => {
      const path = "/therapy-requests/" + requestId
      const h = harness(
        t,
        (c, route) =>
          ok(
            c.method === "delete"
              ? true
              : route === "/therapy-requests"
              ? [request()]
              : request()
          ),
        [ROLES.ADMIN]
      )
      await h.send("/menu", "Заявки", "Новые заявки")
      await h.click("row0")
      assert.ok(
        h
          .screen()
          .items.some(({ text }) => text === "Удалить заявку от 02.12.2026")
      )
      await h.send("Удалить заявку от 02.12.2026")
      assert.deepEqual(
        h.writes().map(({ method, url }) => [method, new URL(url!).pathname]),
        [["delete", path]]
      )
    })

    it("lists same-day sessions by time and number and deletes only the selected session", async (t) => {
      const sameTime = Date.parse(instant)
      const sessions = [
        makeTherapySession({
          _id: "1".repeat(24),
          client: user,
          psychologist: profile,
          clientEntryId: entryId,
          dateTime: sameTime,
        }),
        makeTherapySession({
          _id: "2".repeat(24),
          client: user,
          psychologist: profile,
          clientEntryId: entryId,
          dateTime: sameTime,
          createdAt: new Date().toISOString(),
        }),
        makeTherapySession({
          _id: "3".repeat(24),
          client: user,
          psychologist: profile,
          clientEntryId: entryId,
          dateTime: sameTime + 3600000,
        }),
      ]
      const row = {
        ...card(entryId),
        personSessionCount: 3,
        sessions: sessions.map(({ _id, dateTime }) => ({ _id, dateTime })),
      }
      const h = harness(t, (c, path) => {
        if (c.method === "delete") return ok(true)
        if (path === clientsPath) return ok([row])
        if (path === clientsPath + "/" + entryId) return ok(row)
        if (path === pairSessionsPath) return ok(row.sessions)
        return ok(sessions.find(({ _id }) => path.endsWith(_id)))
      })
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      await h.click("row0")
      assert.match(h.screen().text, /Сессии с клиентом: 3/)
      await h.click("action0")
      const prefix = "Сессия от 02.12.2026 в "
      assert.deepEqual(
        h.screen().items.map(({ text }) => text),
        [
          prefix + getLocalTimeString(sameTime + 3600000),
          prefix + getLocalTimeString(sameTime) + " · № 1",
          prefix + getLocalTimeString(sameTime) + " · № 2",
        ]
      )
      await h.click("session2")
      await h.send("Удалить сессию от 02.12.2026")
      assert.deepEqual(
        h.writes().map(({ method, url }) => [method, new URL(url!).pathname]),
        [["delete", "/therapy-sessions/" + sessions[1]._id]]
      )
    })

    it("opens all seven unlinked sessions from an archived card without granting deletion", async (t) => {
      const legacySessions = Array.from({ length: 7 }, (_, index) =>
        makeTherapySession({
          _id: (index + 1).toString().repeat(24),
          client: user,
          psychologist: profile,
          therapyRequest: makeTherapyRequest({ _id: requestId }),
          dateTime: Date.parse(instant) - index * 24 * 60 * 60 * 1000,
          createdAt: new Date().toISOString(),
          descr: "Историческая встреча " + (index + 1),
        })
      )
      const archivedCard = {
        ...card(entryId, "archived"),
        personSessionCount: 7,
      }
      let mismatch: "client" | "psychologist" | undefined
      const h = harness(t, (c, path) => {
        if (path === clientsPath) return ok([archivedCard])
        if (path === clientsPath + "/" + entryId) return ok(archivedCard)
        if (path === pairSessionsPath) {
          assert.equal(c.params?.view, "history")
          return ok(
            legacySessions.map(({ _id, dateTime }) => ({ _id, dateTime }))
          )
        }
        const session = legacySessions.find(({ _id }) => path.endsWith(_id))
        assert.ok(session)
        if (mismatch)
          return ok({
            ...session,
            [mismatch]: { ...session[mismatch], _id: otherOwner },
            descr: "PRIVATE_OTHER_SESSION",
          })
        return ok(session)
      })
      await h.send("/menu", "Мои клиенты", "Архив")
      await h.click("row0")
      assert.match(h.screen().text, /Сессии с клиентом: 7/)
      assert.match(h.screen().text, /Сессии курса: 0/)
      assert.match(h.screen().text, /Часы курса: 0/)
      assert.ok(h.screen().buttons.every((b) => b.text !== "Добавить сессию"))
      await h.click("action0")
      assert.equal(h.screen().items.length, 7)
      assert.doesNotMatch(h.screen().text, /Историческая встреча/)
      for (let index = 0; index < legacySessions.length; index++) {
        await h.click("session" + index)
        assert.ok(h.screen().text.includes(legacySessions[index].descr))
        assert.ok(
          h.screen().buttons.every((b) => !b.text.startsWith("Удалить"))
        )
        await h.click("back")
      }
      for (const field of ["client", "psychologist"] as const) {
        mismatch = field
        await h.click("session0")
        assert.match(h.screen().text, /Сессия недоступна/)
        assert.doesNotMatch(h.screen().text, /PRIVATE_OTHER_SESSION/)
        await h.click("back")
      }
      assert.equal(h.writes().length, 0)
    })

    it("shows a stored epoch date and an unknown date consistently in list and detail", async (t) => {
      const session = makeTherapySession({
        _id: "2".repeat(24),
        client: user,
        psychologist: profile,
        clientEntryId: entryId,
        dateTime: 0,
        createdAt: new Date().toISOString(),
      })
      const undated = { ...session, _id: "3".repeat(24), dateTime: null }
      const rows = [undated, session].map(({ _id, dateTime }) => ({
        _id,
        dateTime,
      }))
      const row = { ...card(entryId), sessions: rows, personSessionCount: 2 }
      const h = harness(t, (c, path) => {
        if (path === clientsPath) return ok([row])
        if (path === clientsPath + "/" + entryId) return ok(row)
        assert.equal(c.params?.view, "history")
        if (path === pairSessionsPath) return ok(rows)
        if (path === "/therapy-sessions/" + session._id) return ok(session)
        assert.equal(path, "/therapy-sessions/" + undated._id)
        return ok(undated)
      })
      const epoch = getLocalDateString(new Date(0).toISOString())
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      await h.click("row0")
      await h.click("action0")
      assert.deepEqual(
        h.screen().items.map(({ text }) => text),
        ["Сессия от " + epoch, "Сессия без даты"]
      )
      await h.click("session0")
      assert.ok(h.screen().text.includes("дата: " + epoch))
      await h.click("back")
      await h.click("session1")
      assert.match(h.screen().text, /дата: не указана/)
      assert.deepEqual(
        h.screen().items.map(({ text }) => text),
        ["Удалить сессию"]
      )
      assert.equal(h.writes().length, 0)
    })

    for (const variant of ["removed", "readError"] as const) {
      it(
        "explains a blocked session deletion when the course is " + variant,
        async (t) => {
          const session = makeTherapySession({
            _id: "2".repeat(24),
            client: user,
            psychologist: profile,
            clientEntryId: entryId,
            dateTime: Date.parse(instant),
            createdAt: new Date().toISOString(),
          })
          const row = {
            ...card(entryId),
            sessions: [{ _id: session._id, dateTime: session.dateTime }],
          }
          let block = false
          const h = harness(t, (c, path) => {
            if (c.method === "delete") throw new Error("Unexpected deletion")
            if (path === clientsPath) return ok([row])
            if (path === clientsPath + "/" + entryId) {
              if (!block) return ok(row)
              return variant === "removed"
                ? ok({ ...row, sessions: [] })
                : rejectHttp(c, 503, {})
            }
            if (path === pairSessionsPath) return ok(row.sessions)
            assert.equal(path, "/therapy-sessions/" + session._id)
            return ok(session)
          })
          await h.send("/menu", "Мои клиенты", "Список клиентов")
          await h.click("row0")
          await h.click("action0")
          await h.click("session0")
          assert.ok(
            h.screen().items.some((b) => b.text.startsWith("Удалить сессию"))
          )
          block = true
          await h.send("Удалить сессию от 02.12.2026")
          assert.match(
            h.messages(),
            variant === "removed"
              ? /Сессия недоступна в этой карточке/
              : /Не удалось загрузить карточку. Откройте её заново/
          )
          assert.equal(h.writes().length, 0)
          assert.match(h.screen().text, /Список сессий/)
        }
      )
    }

    it("closes an active session list on access recovery", async (t) => {
      const row = {
        ...card(entryId),
        sessions: [{ _id: requestId, dateTime: Date.parse(instant) }],
      }
      const h = harness(t, (_c, path) =>
        ok(
          path === clientsPath
            ? [row]
            : path === pairSessionsPath
            ? row.sessions
            : row
        )
      )
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      await h.click("row0")
      await h.click("action0")
      const list = h.screen()
      h.actor.roles = [ROLES.USER]
      await h.click("session0")
      assert.ok(h.deletedMessages().includes(list.id))
      assert.equal(h.writes().length, 0)
    })

    it("rechecks an edit at submission, reports uncertain writes and never replays them from a stale callback", async (t) => {
      let moved = false
      let fail = false
      const h = harness(t, (c, path) => {
        if (c.method === "put") {
          assert.ok(fail)
          throw new AxiosError("PRIVATE_TOKEN_DIAGNOSTIC", "ETIMEDOUT", c)
        }
        if (path.endsWith("/clients")) return ok([card(entryId)])
        return ok(card(entryId, moved ? "archived" : "active"))
      })
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      await h.click("row0")
      await h.click("action1")
      moved = true
      await h.send("Первое описание")
      assert.match(h.messages(), /перемещена в архив/)
      assert.equal(h.writes().length, 0)
      moved = false
      fail = true
      await h.click("row0")
      const cardScreen = h.screen()
      await h.click("action1")
      await h.send("Новое описание")
      await h.legacyClick("action1", cardScreen.id)
      assert.match(h.messages(), /Результат действия не подтверждён/)
      assert.doesNotMatch(h.allCalls(), /PRIVATE_TOKEN_DIAGNOSTIC/)
      assert.equal(h.writes().length, 1)
    })

    it("loads a queue again when reopened after a read failure", async (t) => {
      let canLoad = false
      const h = harness(t, (c) =>
        canLoad ? ok([]) : rejectHttp(c, 503, { message: archiveComment })
      )
      await h.send("/menu", "Мои клиенты", "Архив")
      assert.match(h.screen().text, /Не удалось загрузить список/)
      canLoad = true
      await h.click("back")
      await h.send("Архив")
      assert.match(h.screen().text, /Список пуст/)
      assert.doesNotMatch(h.allCalls(), /PRIVATE_ARCHIVE/)
    })

    it("opens an optional comment form on the exact second card and only archives on Finish", async (t) => {
      let archived = false
      const exactPath = clientsPath + "/" + second
      const h = harness(t, (c, path) => {
        if (c.method === "post") {
          assert.equal(path, exactPath + "/archive")
          archived = true
          return ok({
            ...receipt,
            therapyRequestId: null,
            clientEntryId: second,
            transitionedAt: apiReceiptDate,
          })
        }
        if (path === clientsPath)
          return ok(archived ? [card(entryId)] : [card(second), card(entryId)])
        return ok({
          ...card(second, archived ? "archived" : "active"),
          sessions: [{ _id: requestId, dateTime: 0 }],
          history,
        })
      })
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      await h.click("row1")
      assert.match(h.screen().text, /Сессии курса: 1/)
      assert.deepEqual(
        h
          .screen()
          .items.slice(-2)
          .map(({ text }) => text),
        ["История архива", "В архив"]
      )
      await h.click("archive")
      const prompt = h.screen()
      const details = h.screen(prompt.id - 1)
      assert.match(
        details.text,
        /В архив перейдёт только карточка клиента\. Связанной заявки нет/
      )
      assert.ok(details.text.includes(second))
      assert.match(prompt.rawText, /Введите \*КОММЕНТАРИЙ\* или пропустите/)
      assert.doesNotMatch(prompt.text, /Enter|500|Завершить/)
      assert.deepEqual(
        prompt.items.map(({ text }) => text),
        ["Пропустить"]
      )
      await h.send("Черновик, который не отправили")
      const confirmation = h.screen()
      assert.match(confirmation.text, /Комментарий добавлен/)
      assert.deepEqual(
        confirmation.items.map(({ text }) => text),
        ["Завершить"]
      )
      assert.equal(h.writes().length, 0)
      assert.ok(h.deletedMessages().includes(details.id))
      await h.click("back")
      assert.deepEqual(
        h.screen().items.map(({ text }) => text),
        ["Пропустить"]
      )
      assert.ok(h.deletedMessages().includes(confirmation.id))
      await h.click("back")
      assert.match(h.screen().text, /Вторая карточка/)
      assert.equal(h.writes().length, 0)
      await h.click("archive")
      await h.click("skip")
      assert.match(h.screen().text, /Комментарий пропущен/)
      assert.equal(h.writes().length, 0)
      await h.click("finish")
      assert.equal(h.screen().items.length, 1)
      await h.send("Завершить")
      assert.deepEqual(
        h.writes().map(({ data }) => data),
        [{ expectedVersion: version }]
      )
      assert.match(
        h.messages(),
        /\*Статус\*: В архиве\r\n\*Состояние изменено\*: 01\\\.12\\\.2026/
      )
    })

    for (const from of ["client", "request"] as const) {
      it(
        "moves the linked pair with one command from the " +
          from +
          " view and restores the original working view",
        async (t) => {
          let archived = false
          const clientPath = clientsPath + "/" + entryId
          const requestPath = "/therapy-requests/" + requestId
          const source = from === "client" ? clientPath : requestPath
          const h = harness(t, (c, path) => {
            const entry = {
              ...card(entryId, archived ? "archived" : "active"),
              expectedVersion: archived ? altVersion : version,
              therapyRequestId: requestId,
              therapyRequest: { _id: requestId, createdAt: instant },
            }
            const pairedRequest = {
              ...request(requestId, archived ? "archived" : "accepted"),
              accepted: true,
              name: "Имя из заявки",
              clientEntryId: entryId,
              expectedVersion: archived ? altVersion : version,
            }
            if (c.method === "post") {
              assert.equal(path, source + (archived ? "/restore" : "/archive"))
              archived = !archived
              return ok({
                ...receipt,
                status: archived ? "archived" : "accepted",
              })
            }
            if (path.toLowerCase() === clientPath.toLowerCase())
              return ok(entry)
            if (path === requestPath) return ok(pairedRequest)
            const inArchive = c.params?.status === "archived"
            assert.ok(
              path === clientsPath ||
                path === "/therapy-requests/psychologist/me"
            )
            return ok(
              archived === inArchive
                ? [path === clientsPath ? entry : pairedRequest]
                : []
            )
          })
          const group = from === "client" ? "Мои клиенты" : "Мои заявки"
          const working =
            from === "client" ? "Список клиентов" : "Принятые заявки"
          await h.send("/menu", group, working)
          await h.click("row0")
          await h.click("archive")
          const details = h.screen(h.screen().id - 1)
          assert.match(
            details.text,
            /Карточка клиента и принятая заявка вместе перейдут в архив/
          )
          assert.match(details.text, /Клиент: Синтетический клиент/)
          assert.match(details.text, /Психолог: .+/)
          assert.match(details.text, /Дата заявки: 02\.12\.2026/)
          await h.click("skip")
          await h.click("finish")
          assert.match(h.screen().text, /Список пуст/)
          await h.click("back")
          await h.send("Архив")
          await h.click("row0")
          await h.click("restore")
          assert.match(
            h.screen().text,
            /Карточка клиента и принятая заявка вернутся в рабочие списки/
          )
          await h.click("back")
          await h.click("back")
          assert.equal(h.writes().length, 1)
          await h.click("row0")
          await h.click("restore")
          await h.click("confirmTransition")
          assert.deepEqual(
            h.writes().map(({ data }) => data),
            [{ expectedVersion: version }, { expectedVersion: altVersion }]
          )
          assert.match(
            h.messages(),
            /\*Статус\*: Принята\r\n\*Состояние изменено\*:/
          )
          assert.match(h.screen().text, new RegExp(working))
          assert.ok(
            h
              .screen()
              .buttons.some((b) =>
                b.text.includes(
                  from === "client" ? "Синтетический клиент" : "Имя из заявки"
                )
              )
          )
        }
      )
    }

    it("archives and restores an unassigned Editor request without creating a client", async (t) => {
      let archived = false
      const h = harness(
        t,
        (c, path) => {
          if (c.method === "post") {
            assert.equal(
              path,
              "/therapy-requests/" +
                requestId +
                (archived ? "/restore" : "/archive")
            )
            archived = !archived
            return ok({
              ...receipt,
              clientEntryId: null,
              psychologistId: null,
              status: archived ? "archived" : "pending",
            })
          }
          const row = {
            ...request(requestId, archived ? "archived" : "pending", false),
            expectedVersion: archived ? altVersion : version,
          }
          return ok(
            path === "/therapy-requests"
              ? archived === (c.params?.status === "archived")
                ? [row]
                : []
              : row
          )
        },
        [ROLES.EDITOR]
      )
      await h.send("/menu", "Заявки", "Новые заявки")
      await h.click("row0")
      await h.click("archive")
      const details = h.screen(h.screen().id - 1)
      assert.match(details.text, /Закрыть до принятия\?/)
      assert.match(details.text, /только непринятая заявка/)
      await h.click("skip")
      await h.click("finish")
      await h.click("back")
      await h.send("Архив")
      await h.click("row0")
      await h.click("restore")
      await h.click("confirmTransition")
      assert.match(h.messages(), /\*Статус\*: Новая\r\n\*Состояние изменено\*:/)
      assert.match(h.screen().text, /Новые заявки/)
      assert.deepEqual(h.calls().at(-1)?.params, { accepted: false })
      assert.equal(h.writes().length, 2)
    })

    it("retains the exact normalized comment after a lost response and recovers the original receipt only on explicit repeat", async (t) => {
      let archived = false
      const punctuation = "[*x*](_!) \\ # "
      const sentComment = punctuation + "a".repeat(500 - punctuation.length)
      const h = harness(t, (c, path) => {
        if (c.method === "post") {
          if (!archived) {
            archived = true
            throw new AxiosError("PRIVATE_SERVER_BODY", "ETIMEDOUT", c)
          }
          return ok({
            ...receipt,
            therapyRequestId: null,
            transitionedAt: apiReceiptDate,
          })
        }
        if (path === clientsPath) return ok(archived ? [] : [card(entryId)])
        return ok({
          ...card(entryId, archived ? "archived" : "active"),
          expectedVersion: archived ? altVersion : version,
        })
      })
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      await h.click("row0")
      await h.click("archive")
      await h.send("a".repeat(501))
      assert.match(h.messages(), /Комментарий слишком длинный/)
      assert.deepEqual(
        h.screen().items.map(({ text }) => text),
        ["Пропустить"]
      )
      assert.doesNotMatch(h.messages(), /a{501}/)
      assert.equal(h.writes().length, 0)
      await h.send("  " + sentComment + "  ")
      assert.ok(!h.messages().includes(sentComment))
      assert.ok(h.screen().buttons.every((b) => !b.text.includes(sentComment)))
      assert.equal(h.writes().length, 0)
      await h.click("finish")
      assert.match(
        h.screen().text,
        /не удалось подтвердить.*\nТекущий статус: В архиве/
      )
      assert.doesNotMatch(h.screen().text, /PRIVATE_|\[\*x\*\]/)
      await h.send("Завершить")
      assert.equal(h.writes().length, 1)
      assert.doesNotMatch(
        h.messages(),
        /\*Состояние изменено\*: 01\\\.12\\\.2026/
      )
      const retry = h.screen().id
      await h.click("repeat")
      await h.click("repeat", retry)
      assert.deepEqual(
        h.writes().map(({ data }) => data),
        [
          { expectedVersion: version, comment: sentComment },
          { expectedVersion: version, comment: sentComment },
        ]
      )
      assert.match(
        h.messages(),
        /\*Статус\*: В архиве\r\n\*Состояние изменено\*: 01\\\.12\\\.2026/
      )
      assert.doesNotMatch(
        h.allCalls(),
        /PRIVATE_SERVER_BODY|PRIVATE_ARCHIVE|BEARER_FOR_/
      )
    })

    it("treats a blank comment as omitted and discards comments on form cancellation", async (t) => {
      const h = harness(t, (c, path) => {
        if (c.method === "post")
          return ok({ ...receipt, therapyRequestId: null })
        return ok(path === clientsPath ? [card(entryId)] : card(entryId))
      })
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      await h.click("row0")
      await h.click("archive")
      await h.send("Текст до выхода в меню")
      await h.click("root")
      assert.equal(h.writes().length, 0)
      assert.match(h.screen().text, /Основное меню/)
      await h.send("Мои клиенты", "Список клиентов")
      await h.click("row0")
      await h.click("archive")
      await h.send("   ")
      assert.match(h.screen().text, /Комментарий пропущен/)
      assert.equal(h.writes().length, 0)
      await h.click("finish")
      assert.deepEqual(
        h.writes().map(({ data }) => data),
        [{ expectedVersion: version }]
      )
    })

    it("rechecks the displayed version on Finish after skipping the comment", async (t) => {
      let detailVersion = version
      const h = harness(t, (_c, path) =>
        path === clientsPath
          ? ok([card(entryId)])
          : ok({ ...card(entryId), expectedVersion: detailVersion })
      )
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      await h.click("row0")
      await h.click("archive")
      await h.click("skip")
      assert.equal(h.writes().length, 0)
      detailVersion = altVersion
      await h.click("finish")
      assert.match(h.messages(), /Версия.*карточки изменились/)
      assert.equal(h.writes().length, 0)
    })

    for (const action of ["archive", "restore"] as const) {
      it(
        "identifies the cross-owner Admin target and rejects a changed linked entry on " +
          action,
        async (t) => {
          let changed = false
          const archived = action === "restore"
          const row = {
            ...request(requestId, archived ? "archived" : "accepted"),
            name: "Имя заявителя [тест]_*",
            accepted: true,
            clientEntryId: entryId,
            user: makeUser({
              _id: userId,
              name: "Неподтверждённое имя клиента",
            }),
          }
          const h = harness(
            t,
            (c, path) => {
              assert.equal(c.method, "get")
              if (path === "/therapy-requests") return ok([row])
              assert.equal(path, "/therapy-requests/" + requestId)
              return ok({ ...row, clientEntryId: changed ? second : entryId })
            },
            [ROLES.ADMIN]
          )
          await h.send(
            "/menu",
            "Заявки",
            archived ? "Архив" : "Принятые заявки"
          )
          await h.click("row0")
          await h.click(action)
          const details = archived ? h.screen() : h.screen(h.screen().id - 1)
          assert.match(
            details.rawText,
            /^(?:В архив|Восстановить)\?\r\n\r\n\*Заявка\*: Имя заявителя/
          )
          assert.ok(
            details.rawText.includes(
              String.raw`*Заявка*: Имя заявителя \[тест\]\_\*`
            )
          )
          assert.match(details.rawText, /\*Карточка клиента\*: /)
          assert.match(details.rawText, /\*Дата заявки\*: /)
          assert.match(details.rawText, /\*Психолог\*: Psy One/)
          assert.match(details.text, /Заявка: Имя заявителя/)
          assert.match(details.text, /Психолог: Psy One/)
          assert.match(details.text, /Дата заявки: 02\.12\.2026/)
          assert.ok(details.text.toLowerCase().includes(entryId.toLowerCase()))
          assert.doesNotMatch(
            details.text,
            /Неподтверждённое имя клиента|^Клиент:|PRIVATE_ARCHIVE/m
          )
          if (!archived) await h.click("skip")
          changed = true
          await h.click(archived ? "confirmTransition" : "finish")
          assert.match(h.messages(), /изменил/)
          assert.equal(h.writes().length, 0)
        }
      )
    }

    it("does not substitute a different request when OPENING_BUSY names another transition", async (t) => {
      const row = request(requestId, "accepted")
      const h = harness(
        t,
        (c, path) => {
          if (c.method === "post")
            return rejectHttp(c, 409, {
              statusCode: 409,
              code: "OPENING_BUSY",
              targetId: requestId,
              resumeRequestId: second,
              resumeAction: "archive",
              comment: archiveComment,
            })
          if (path === "/therapy-requests") return ok([row])
          assert.equal(path, "/therapy-requests/" + requestId)
          return ok(row)
        },
        [ROLES.ADMIN]
      )
      await h.send("/menu", "Заявки", "Принятые заявки")
      await h.click("row0")
      await h.click("archive")
      await h.click("skip")
      await h.click("finish")
      assert.match(h.screen().text, /не удалось подтвердить/)
      assert.doesNotMatch(h.screen().text, /PRIVATE_ARCHIVE/)
      assert.ok(
        h
          .screen()
          .buttons.every((button) => !button.text.startsWith("Повторить"))
      )
      await h.click("back")
      assert.equal(h.writes().length, 1)
      assert.ok(h.calls().every((call) => !call.url?.includes(second)))
    })

    it("separates a restored pair's history, the person's form defaults and fresh cumulative hours", async (t) => {
      const exact = makeTherapySession({
        _id: "5".repeat(24),
        client: user,
        psychologist: profile,
        clientEntryId: entryId,
        descr: "Записанная встреча",
        dateTime: Date.parse("2025-11-01T10:00:00Z"),
        price: { value: 184, currency: CURRENCIES.GEL },
        commission: { value: 37, currency: CURRENCIES.GEL },
      })
      const legacy = makeTherapySession({
        _id: "6".repeat(24),
        client: user,
        psychologist: profile,
        therapyRequest: makeTherapyRequest({ _id: requestId }),
        descr: "Старая встреча по заявке",
        dateTime: Date.parse("2025-11-02T10:00:00Z"),
      })
      const previousPrices = [
        makeTherapySession({
          client: user,
          psychologist: profile,
          createdAt: "2025-11-01T10:00:00Z",
          price: { value: 110, currency: CURRENCIES.GEL },
        }),
        makeTherapySession({
          client: user,
          psychologist: profile,
          clientEntryId: second,
          createdAt: "2025-11-03T10:00:00Z",
          duration: 90,
          price: { value: 173, currency: CURRENCIES.USD },
        }),
        makeTherapySession({
          client: user,
          psychologist: makePsychologist({ _id: otherOwner }),
          createdAt: "2025-11-04T10:00:00Z",
          duration: 120,
          price: { value: 987, currency: CURRENCIES.EUR },
        }),
      ]
      const detailPath = clientsPath + "/" + entryId
      const writes: AddTherapySessionDto[] = []
      let archived = true
      let personHours = 8.5
      const h = harness(t, (c, path) => {
        if (c.method === "post" && path === detailPath + "/restore") {
          archived = false
          return ok({ ...receipt, status: "accepted" })
        }
        if (c.method === "post" && path === "/therapy-sessions/me") {
          const body = JSON.parse(c.data) as AddTherapySessionDto
          assert.equal(archived, false)
          writes.push(body)
          personHours += body.duration / 60
          return {
            status: 201,
            data: { ...body, _id: "7".repeat(24), psychologist: ownerId },
          }
        }
        const row = {
          ...card(entryId, archived ? "archived" : "active"),
          therapyRequestId: requestId,
          therapyRequest: { _id: requestId, createdAt: instant },
          expectedVersion: archived ? version : altVersion,
          sessions: [exact, legacy].map(({ _id, dateTime, duration }) => ({
            _id,
            dateTime,
            duration,
          })),
          personHours,
        }
        if (path === clientsPath)
          return ok(archived === (c.params?.status === "archived") ? [row] : [])
        if (path === detailPath) return ok(row)
        if (path.toLowerCase() === pairSessionsPath)
          return ok(
            c.params?.view === "history" ? row.sessions : previousPrices
          )
        if (path === "/therapy-sessions/" + exact._id) return ok(exact)
        if (path === "/therapy-sessions/" + legacy._id) return ok(legacy)
        throw new Error("Unexpected route")
      })
      await h.send("/menu", "Мои клиенты", "Архив")
      await h.click("row0")
      assert.match(h.screen().text, /Сессии курса: 2/)
      assert.ok(h.screen().buttons.every((b) => b.text !== "Добавить сессию"))
      await h.click("action0")
      assert.equal(h.screen().items.length, 2)
      const sessionListId = h.screen().id
      await h.click("session1")
      assert.match(h.messages(), /цена[^\n]*184 gel/i)
      assert.match(h.messages(), /комиссия[^\n]*37 gel/i)
      await h.click("back")
      await h.click("session0")
      assert.match(h.messages(), /Старая встреча по заявке/)
      assert.equal(
        h
          .calls()
          .filter(
            (c) => c.url?.toLowerCase().endsWith(pairSessionsPath) && !c.params
          ).length,
        0
      )
      await h.click("back")
      await h.click("back")
      assert.ok(!h.deletedMessages().includes(sessionListId))
      assert.ok(
        !h
          .editedMessages()
          .some((payload) => payload.message_id === sessionListId)
      )
      await h.click("restore")
      await h.click("confirmTransition")
      assert.match(h.screen().text, /Список клиентов/)
      await h.click("row0")
      assert.ok(h.screen().buttons.some((b) => b.text === "В архив"))
      await h.click("action1")
      await h.pickPastDate()
      await h.send("Пропущенная встреча", "один час", CURRENCIES.GEL)
      personHours = 9.5
      await h.send("100")
      await h.click("row0")
      await h.click("action1")
      await h.pickPastDate()
      await h.send("Следующая встреча", "валюта >", "цена >", "230")
      assert.deepEqual(
        writes.map(({ duration }) => duration),
        [60, 90]
      )
      assert.deepEqual(
        writes.map(
          ({
            client,
            clientEntryId,
            therapyRequest,
            dateTime,
            commission,
          }) => ({
            client,
            clientEntryId,
            therapyRequest,
            dateTime,
            commission,
          })
        ),
        [
          {
            client: userId,
            clientEntryId: entryId,
            therapyRequest: requestId,
            dateTime: parseRuDate("01.12.2025"),
            commission: { value: 25, currency: CURRENCIES.GEL },
          },
          {
            client: userId,
            clientEntryId: entryId,
            therapyRequest: requestId,
            dateTime: parseRuDate("01.12.2025"),
            commission: { value: 0, currency: CURRENCIES.USD },
          },
        ]
      )
      assert.equal(h.writes().length, 3)
    })

    for (const [minutes, price, commission, duration = 120] of [
      [480, 120, 60],
      [550, 40.8, 17, 60],
      [500, 120, 50],
      [500.5, 120, 49],
      [599, 480, 2],
      [599.5, 480, 1],
      [600, 480, 0],
      [601, 480, 0],
    ]) {
      it(
        "calculates the commission from " + minutes + " historical minutes",
        async (t) => {
          const row = { ...card(entryId), personHours: minutes / 60 }
          const h = harness(t, (c, path) => {
            if (c.method === "post") {
              const body = JSON.parse(c.data)
              return { status: 201, data: { ...body, _id: requestId } }
            }
            if (path === clientsPath) return ok([row])
            if (path === clientsPath + "/" + entryId) return ok(row)
            return ok([])
          })
          await h.send("/menu", "Мои клиенты", "Список клиентов")
          await h.click("row0")
          await h.send("Добавить сессию")
          await h.pickPastDate()
          await h.send(
            "Исторический пример",
            duration === 60 ? "один час" : "два часа",
            CURRENCIES.GEL,
            String(price)
          )
          assert.equal(h.writes().length, 1)
          const body = h.writes()[0].data as AddTherapySessionDto
          assert.equal(body.duration, duration)
          assert.deepEqual(body.commission, {
            value: commission,
            currency: CURRENCIES.GEL,
          })
        }
      )
    }

    it("matches an independent integer reference across prices, rounding boundaries and durations", () => {
      // History in hundredths of a minute, prices in thousandths of a currency
      // unit. The reference compares thresholds by multiplication.
      let cases = 0
      for (const duration of [60, 90, 120]) {
        for (const minutes of [
          0, 48000, 50000, 50050, 54999, 55000, 55001, 55555, 59999, 60000,
          60001, 72212,
        ]) {
          for (const price of [
            0, 1999, 2000, 2001, 40799, 40800, 40801, 72031, 120000, 479999,
            480000, 480001,
          ]) {
            const left = Math.min(duration * 100, Math.max(0, 60000 - minutes))
            const payoutHundredThousandths = price * left
            const unitThreshold = 2 * duration * 100 * 1000
            let expected = 0
            while ((expected + 1) * unitThreshold <= payoutHundredThousandths)
              expected++
            assert.equal(
              calculateSessionCommission(
                minutes / 100 / 60,
                duration,
                price / 1000
              ),
              expected,
              JSON.stringify({ minutes, duration, price })
            )
            cases++
          }
        }
      }
      assert.equal(cases, 432)
      assert.equal(
        calculateSessionCommission(550 / 60, 60, 40.79999999999999),
        16
      )
      assert.equal(
        calculateSessionCommission(550 / 60, 60, 40.80000000000001),
        17
      )
      assert.equal(calculateSessionCommission(0, 60, -0.001), -1)
    })

    for (const raw of [
      "40,80",
      "40.80abc",
      "40.800000000000001",
      "1e-400",
      "Infinity",
    ]) {
      it(
        "rejects price input that cannot be sent unchanged: " + raw,
        async (t) => {
          const row = card(entryId)
          const h = harness(t, (c, path) => {
            assert.equal(c.method, "get")
            return ok(
              path === clientsPath
                ? [row]
                : path === clientsPath + "/" + entryId
                ? row
                : []
            )
          })
          await h.send("/menu", "Мои клиенты", "Список клиентов")
          await h.click("row0")
          await h.send("Добавить сессию")
          await h.pickPastDate()
          await h.send("Сессия", "один час", CURRENCIES.GEL, raw)
          assert.match(h.messages(), /Введите цену числом/)
          assert.deepEqual(h.writes(), [])
        }
      )
    }

    it("only allows viewing when a historical session's course link changed after the card was read", async (t) => {
      const sessionId = "8".repeat(24)
      const detail = {
        ...card(entryId),
        therapyRequestId: requestId,
        therapyRequest: { _id: requestId, createdAt: instant },
        sessions: [{ _id: sessionId, dateTime: Date.parse(instant) }],
      }
      const h = harness(t, (c, path) => {
        assert.equal(c.method, "get")
        if (path === clientsPath) return ok([detail])
        if (path === clientsPath + "/" + entryId) return ok(detail)
        if (path === pairSessionsPath) return ok(detail.sessions)
        assert.equal(path, "/therapy-sessions/" + sessionId)
        return ok(
          makeTherapySession({
            _id: sessionId,
            client: user,
            psychologist: profile,
            createdAt: new Date().toISOString(),
            descr: "SESSION_NO_LONGER_LINKED",
          })
        )
      })
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      await h.click("row0")
      await h.click("action0")
      await h.click("session0")
      assert.match(h.screen().text, /SESSION_NO_LONGER_LINKED/)
      assert.ok(h.screen().buttons.every((b) => !b.text.startsWith("Удалить")))
    })

    it("refuses backdated submission from a form opened before the exact card was archived", async (t) => {
      let archived = false
      const h = harness(t, (c, path) => {
        assert.equal(c.method, "get")
        if (path.startsWith("/therapy-sessions/psychologist/me/client/"))
          return ok([])
        const row = card(second, archived ? "archived" : "active")
        if (path === clientsPath)
          return ok(archived ? [card(entryId)] : [row, card(entryId)])
        assert.equal(path, clientsPath + "/" + second)
        return ok(row)
      })
      await h.send("/menu", "Мои клиенты", "Список клиентов")
      await h.click("row1")
      await h.click("action0")
      await h.pickPastDate()
      await h.send("Пропущенная встреча", "один час", CURRENCIES.GEL)
      archived = true
      await h.send("100")
      assert.equal(h.writes().length, 0)
      assert.match(h.messages(), /Карточка перемещена в архив/)
      assert.equal(h.screen().items.length, 1)
    })

    for (const change of [
      "different version",
      "already restored",
      "missing",
      "forbidden",
      "actions withdrawn",
      "API conflict",
    ] as const) {
      it("refreshes stale restore confirmation on " + change, async (t) => {
        let changed = false
        const h = harness(t, (c, path) => {
          if (c.method === "post") {
            assert.equal(change, "API conflict")
            return rejectHttp(c, 409, {
              statusCode: 409,
              code: "VERSION_STALE",
              comment: archiveComment,
            })
          }
          if (path === clientsPath)
            return ok(changed ? [] : [card(entryId, "archived")])
          if (changed && change === "missing")
            return rejectHttp(c, 404, { message: archiveComment })
          if (changed && change === "forbidden")
            return rejectHttp(c, 403, { message: archiveComment })
          const row = card(
            entryId,
            changed && change === "already restored" ? "active" : "archived"
          )
          if (changed && change === "different version")
            row.expectedVersion = altVersion
          if (changed && change === "actions withdrawn")
            return ok({
              ...row,
              allowedActions: [],
              history: undefined,
              archive: undefined,
            })
          return ok(row)
        })
        await h.send("/menu", "Мои клиенты", "Архив")
        await h.click("row0")
        await h.click("restore")
        changed = true
        await h.click("confirmTransition")
        assert.equal(h.writes().length, change === "API conflict" ? 1 : 0)
        assert.match(h.messages(), /изменил|не найдена|ограничен/)
        assert.doesNotMatch(h.screen().text, /PRIVATE_ARCHIVE/)
        assert.match(h.screen().text, /Список пуст/)
      })
    }
  }
)

// Reminder acceptance runs through the real middleware, cloned session replay,
// displayed reply keyboard and HTTP adapter; no Telegram connection is opened.
describe("therapy request reminders menu", { timeout: 10000 }, () => {
  const decision = {
    expectedAssignmentRevision: 7,
    expectedCourseVersion: version,
    expectedOwner: ownerId,
    context: "personal",
  }
  const current = () => ({
    ...request(),
    assignmentRevision: 7,
    assignedAt: instant,
    waitingForClientAt: null as string | null,
    canMarkWaiting: true,
  })
  it("marks waiting once from the displayed card with the original choice, preserving the other actions", async (t) => {
    const row = current()
    const h = harness(t, (config, path) => {
      if (config.method === "post") {
        assert.equal(path, `/therapy-requests/${requestId}/waiting-for-client`)
        assert.deepEqual(JSON.parse(config.data), decision)
        row.waitingForClientAt = instant
        row.canMarkWaiting = false
        return ok(true)
      }
      return ok(structuredClone(path.endsWith("/me") ? [row] : row))
    })
    await h.send("/menu", "Мои заявки", "Новые заявки")
    await h.click("row0")
    assert.ok(h.screen().items.some((b) => b.text === "Ожидаю ответа клиента"))
    assert.match(h.screen().text, /Дата назначения.*02.12.2026/)
    await h.send("Ожидаю ответа клиента")
    assert.equal(h.writes().length, 1)
    assert.ok(!h.screen().items.some((b) => b.text === "Ожидаю ответа клиента"))
    assert.match(h.screen().text, /Ожидаю ответа клиента.*02.12.2026/)
    assert.ok(h.screen().items.some((b) => b.text.startsWith("Принять")))
    assert.ok(h.screen().items.some((b) => b.text.startsWith("Вернуть")))
    assert.ok(
      h.screen().items.some((b) => b.text === "Передать другому психологу")
    )
    await h.send("Ожидаю ответа клиента")
    assert.equal(h.writes().length, 1)
    assert.equal(row.assignedAt, instant)
    assert.equal(row.assignmentRevision, 7)
  })
  for (const action of [
    "Принять заявку от 02.12.2026",
    "Ожидаю ответа клиента",
    "Вернуть администратору от 02.12.2026",
    "Передать другому психологу",
  ]) {
    it("rejects old A→B→A selection before " + action, async (t) => {
      const row = current()
      const h = harness(t, (_config, path) =>
        ok(structuredClone(path.endsWith("/me") ? [row] : row))
      )
      await h.send("/menu", "Мои заявки", "Новые заявки")
      await h.click("row0")
      row.assignmentRevision = 9
      await h.send(action)
      assert.equal(h.writes().length, 0)
      assert.match(h.messages(), /Назначение изменилось/)
    })
  }
  it("keeps old API reads but offers no assignment mutations when revision is absent", async (t) => {
    const row: ReturnType<typeof current> & { assignmentRevision?: number } =
      current()
    Reflect.deleteProperty(row, "assignmentRevision")
    const h = harness(t, (_config, path) =>
      ok(structuredClone(path.endsWith("/me") ? [row] : row))
    )
    await h.send("/menu", "Мои заявки", "Новые заявки")
    await h.click("row0")
    assert.match(h.screen().text, /Тестовая заявка/)
    assert.ok(
      !h
        .screen()
        .items.some((b) => /Принять|Вернуть|Передать|Ожидаю/.test(b.text))
    )
    assert.equal(h.writes().length, 0)
  })
  for (const route of ["p", "m"] as const)
    it(
      "opens exact reminder route " + route + " and returns to its queue",
      async (t) => {
        const row = current()
        const roles = route === "m" ? [ROLES.ADMIN] : [ROLES.PSYCHOLOGIST]
        const h = harness(
          t,
          (config, path) => {
            if (path.includes("/reminders/")) {
              assert.equal(path, `/therapy-requests/reminders/${requestId}`)
              assert.deepEqual(config.params, { route, assignmentRevision: 7 })
              return ok(row)
            }
            if (path.endsWith("/attention"))
              return { ...ok([row]), headers: { "x-total-count": "1" } }
            return ok(structuredClone(path.endsWith("/me") ? [row] : row))
          },
          roles
        )
        await h.send("/menu")
        await h.clickReminder(route, requestId, 7)
        assert.match(h.screen().text, /Тестовая заявка/)
        await h.click("back")
        assert.match(
          h.screen().text,
          route === "p" ? /Новые заявки/ : /Требуют внимания/
        )
      }
    )
  it("rejects stale reminder without disclosing a request and cleans private content after role loss", async (t) => {
    const row = current()
    const h = harness(t, (config, path) => {
      if (path.includes("/reminders/")) return rejectHttp(config, 404, {})
      return ok(structuredClone(path.endsWith("/me") ? [row] : row))
    })
    await h.send("/menu")
    const start = h.sentMessages().length
    await h.clickReminder("p", requestId, 6)
    assert.doesNotMatch(
      JSON.stringify(h.sentMessages().slice(start)),
      /Тестовая заявка|Need help/
    )
    await h.send("/menu", "Мои заявки", "Новые заявки")
    await h.click("row0")
    h.actor.roles = [ROLES.ACCOUNTANT]
    const offset = h.allCalls().length
    await h.send("Ожидаю ответа клиента")
    assert.equal(h.writes().length, 0)
    assert.doesNotMatch(h.allCalls().slice(offset), /Need help/)
  })
  for (const state of ["missing", "forbidden", "empty", "legacy-full"] as const)
    it("distinguishes attention response " + state, async (t) => {
      const h = harness(
        t,
        (config, path) => {
          assert.equal(path, "/therapy-requests/queues/attention")
          if (state === "missing" || state === "forbidden")
            return rejectHttp(config, state === "missing" ? 404 : 403, {})
          return state === "empty"
            ? { ...ok([]), headers: { "x-total-count": "0" } }
            : ok([request()])
        },
        [ROLES.EDITOR]
      )
      await h.send("/menu", "Заявки")
      if (state === "missing") {
        assert.deepEqual(
          h.screen().items.map((b) => b.text),
          ["Новые заявки", "Принятые заявки", "Архив"]
        )
        assert.equal(h.calls().length, 1)
        return
      }
      assert.deepEqual(
        h
          .screen()
          .items.map((b) => b.text)
          .slice(0, 4),
        ["Новые заявки", "Принятые заявки", "Требуют внимания", "Архив"]
      )
      await h.send("Требуют внимания")
      assert.match(
        h.screen().text,
        state === "forbidden"
          ? /ограничен/
          : state === "empty"
          ? /Список пуст/
          : /Не удалось загрузить/
      )
      assert.doesNotMatch(h.screen().text, /Тестовая заявка/)
      assert.equal(h.calls().length, 2)
    })
  for (const button of ["Перейти к клиенту", "Добавить сессию"])
    it("offers the verified accepted pair: " + button, async (t) => {
      let accepted = false
      const pending = current()
      const acceptedRequest = {
        ...pending,
        accepted: true,
        status: "accepted",
        clientEntryId: entryId,
      }
      const client = {
        ...card(entryId),
        psychologistId: ownerId,
        therapyRequestId: requestId,
        therapyRequest: {
          _id: requestId,
          descr: "Need help",
          createdAt: instant,
        },
        sessions: [],
      }
      const h = harness(t, (config, path) => {
        if (config.method === "post") {
          accepted = true
          return { status: 201, data: true }
        }
        if (path === `/psychologists/me/clients/${entryId}`) return ok(client)
        if (path.startsWith("/therapy-sessions")) return ok([])
        if (path === "/psychologists/me/clients") return ok([client])
        return ok(
          path.endsWith("/me")
            ? [accepted ? acceptedRequest : pending]
            : accepted
            ? acceptedRequest
            : pending
        )
      })
      await h.send("/menu", "Мои заявки", "Новые заявки")
      await h.click("row0")
      await h.click("action0")
      assert.match(
        h.screen().text,
        /Заявка принята\.\s+Клиент добавлен в ваш список\. Теперь вы можете вести учёт сессий и комиссии\./
      )
      assert.deepEqual(
        h.screen().items.map((b) => b.text),
        ["Добавить сессию", "Перейти к клиенту"]
      )
      assert.equal(h.writes().length, 1)
      await h.send(button)
      assert.equal(h.writes().length, 1)
      assert.ok(
        h
          .calls()
          .some((c) => c.url?.endsWith(`/psychologists/me/clients/${entryId}`))
      )
      if (button === "Перейти к клиенту")
        assert.match(h.screen().text, /Синтетический клиент/)
      else assert.ok(h.screen().text.length > 0)
    })
})

describe("linked system archive restoration", { timeout: 10000 }, () => {
  for (const targetOwner of [ownerId, null])
    for (const result of [
      "ack",
      "lost",
      "repeat",
      "reserved",
      "request-written",
      "wrong-revision",
      "different-target",
    ] as const) {
      it(`keeps exact restore operation for ${
        targetOwner === null ? "unassigned" : "previous owner"
      }: ${result}`, async (t) => {
        const initial = {
          ...request(requestId, "archived", false),
          assignmentRevision: 7,
          linkedRestore: { expectedVersion: version, targetOwner },
          archive: {
            archivedAt: instant,
            archivedBy: "system:therapy-request-archive",
            reason: "assignment_timeout",
          },
          history: [
            {
              action: "archive",
              at: instant,
              by: "system:therapy-request-archive",
              reason: "assignment_timeout",
            },
          ],
        }
        let current: Record<string, unknown> = initial
        const bodies: Record<string, unknown>[] = []
        const h = harness(
          t,
          (config, path) => {
            if (config.method === "post") {
              assert.equal(path, `/therapy-requests/${requestId}/restore`)
              const body = JSON.parse(config.data)
              assert.equal(body.targetOwner, targetOwner)
              assert.equal(body.expectedVersion, version)
              assert.match(body.operationId, /^[0-9a-f-]{36}$/)
              bodies.push(body)
              const restored = {
                therapyRequestId: requestId,
                clientEntryId: null,
                psychologistId: targetOwner,
                status: "pending",
                transitionedAt: instant,
                operationId: body.operationId,
                inputVersion: version,
                assignmentRevision:
                  result === "wrong-revision" ? 12 : targetOwner ? 8 : 7,
                handoffRevision: targetOwner ? 5 : 4,
                expectedVersion: altVersion,
              }
              if (result !== "repeat" || bodies.length > 1)
                current = {
                  ...initial,
                  ...restored,
                  psychologist: targetOwner ? profile : null,
                  archive: undefined,
                  history: undefined,
                  linkedRestore: undefined,
                  allowedActions: [],
                  restoreReceipt: restored,
                }
              if (
                (result === "reserved" || result === "request-written") &&
                bodies.length === 1
              ) {
                current = {
                  ...(result === "reserved" ? initial : current),
                  caseCode: "REQUEST_LINK_INVALID",
                  allowedActions: [],
                }
                for (const key of [
                  "expectedVersion",
                  "history",
                  "archive",
                  "linkedRestore",
                  "restoreReceipt",
                ])
                  delete current[key]
              }
              if (result === "different-target")
                current = {
                  ...current,
                  psychologistId: otherOwner,
                  psychologist: { _id: otherOwner },
                  expectedVersion: "9".repeat(64),
                }
              if (
                (result === "lost" ||
                  result === "different-target" ||
                  result === "repeat" ||
                  result === "reserved" ||
                  result === "request-written") &&
                bodies.length === 1
              )
                throw new AxiosError("lost", "ETIMEDOUT", config)
              return ok(restored)
            }
            return ok(
              structuredClone(
                path === "/therapy-requests" ? [current] : current
              )
            )
          },
          [ROLES.ADMIN]
        )
        await h.send("/menu", "Заявки", "Архив")
        await h.click("row0")
        assert.match(
          h.screen().text,
          /Автоматически архивирована через 30 дней без решения/
        )
        await h.click("restore")
        assert.match(
          h.screen().text,
          targetOwner ? /прежнему психологу/ : /без назначенного психолога/
        )
        await h.click("confirmTransition")
        if (
          result === "repeat" ||
          result === "reserved" ||
          result === "request-written"
        ) {
          await h.click("repeat")
          assert.deepEqual(bodies[0], bodies[1])
        }
        if (result === "different-target" || result === "wrong-revision") {
          assert.ok(
            !h.screen().items.some((b) => b.text.startsWith("Повторить"))
          )
          assert.doesNotMatch(h.messages(), /Заявка восстановлена/)
        } else assert.match(h.messages(), /Заявка восстановлена/)
        assert.equal(
          bodies.length,
          ["repeat", "reserved", "request-written"].includes(result) ? 2 : 1
        )
      })
    }
})

describe("separate acceptance continuation confirmation", () => {
  for (const linked of [false, true])
    for (const change of ["none", "operation", "revision", "cancel"] as const) {
      it(`${
        linked ? "linked" : "ordinary"
      } rejects changed or cancelled continuation: ${change}`, async (t) => {
        const continuation = {
          operationId: "e".repeat(24),
          owner: ownerId.toLowerCase(),
          assignmentRevision: 7,
          inputVersion: version,
        }
        const base = request()
        Reflect.deleteProperty(base, "expectedVersion")
        let row = {
          ...base,
          assignmentRevision: 7,
          acceptancePending: true,
          caseCode: "ACCEPTANCE_PENDING",
          allowedActions: ["continueAcceptance"],
          acceptanceContinuation: continuation,
          ...(linked
            ? {
                handoffSelection: { owner: ownerId.toLowerCase(), revision: 3 },
              }
            : {}),
        }
        const h = harness(t, (config, path) => {
          if (config.method === "post") {
            const body = JSON.parse(config.data)
            assert.deepEqual(
              body,
              linked
                ? {
                    owner: ownerId.toLowerCase(),
                    revision: 3,
                    action: "accept",
                    continuation,
                  }
                : { continuation }
            )
            return { status: linked ? 200 : 201, data: true }
          }
          return ok(structuredClone(path.endsWith("/me") ? [row] : row))
        })
        await h.send("/menu", "Мои заявки", "Новые заявки")
        await h.click("row0")
        await h.click("action0")
        assert.equal(h.writes().length, 0)
        if (change === "operation")
          row = {
            ...row,
            acceptanceContinuation: {
              ...continuation,
              operationId: "f".repeat(24),
            },
          }
        if (change === "revision")
          row = {
            ...row,
            assignmentRevision: 8,
            acceptanceContinuation: { ...continuation, assignmentRevision: 8 },
          }
        if (change === "cancel") row = { ...row, allowedActions: [] }
        await h.click("resume")
        assert.equal(h.writes().length, change === "none" ? 1 : 0)
        assert.match(
          h.messages(),
          change === "none"
            ? /Заявка принята/
            : /изменилась|Назначение изменилось/
        )
      })
    }
})

it("linked acceptance after a lost reply repeats the saved input and resolves the new handoff before showing both buttons", async (t) => {
  const original = {
    ...request(),
    assignmentRevision: 7,
    handoffSelection: { owner: ownerId.toLowerCase(), revision: 3 },
  }
  const accepted = {
    ...original,
    accepted: true,
    status: "accepted",
    clientEntryId: entryId,
    handoffSelection: { owner: ownerId.toLowerCase(), revision: 4 },
  }
  const client = {
    ...card(entryId),
    psychologistId: ownerId,
    therapyRequestId: requestId,
    therapyRequest: { _id: requestId, createdAt: instant },
    sessions: [],
  }
  let committed = false
  const bodies: unknown[] = []
  const h = harness(t, (config, path) => {
    if (config.method === "post") {
      bodies.push(JSON.parse(config.data))
      if (!committed) {
        committed = true
        throw new AxiosError("lost", "ETIMEDOUT", config)
      }
      assert.deepEqual(bodies[1], bodies[0])
      return ok(true)
    }
    if (path === `/psychologists/me/clients/${entryId}`) return ok(client)
    if (path === "/therapy-requests/psychologist/me")
      return ok([committed ? accepted : original])
    assert.equal(path, `/therapy-requests/linked/${requestId}`)
    if (committed && config.params.revision === 3)
      return rejectHttp(config, 409, {
        statusCode: 409,
        code: "handoff_changed",
      })
    return ok(committed ? accepted : original)
  })
  await h.send("/menu", "Мои заявки", "Новые заявки")
  await h.click("row0")
  await h.click("action0")
  await h.send("Принять заявку")
  assert.equal(bodies.length, 1)
  assert.doesNotMatch(h.messages(), /Заявка принята\./)
  await h.click("repeat")
  assert.equal(bodies.length, 2)
  assert.deepEqual(
    h.screen().items.map((b) => b.text),
    ["Добавить сессию", "Перейти к клиенту"]
  )
})

for (const [linked, confirmed] of [
  [false, true],
  [true, true],
  [true, false],
] as const)
  it(`repeats only the confirmed continuation after a lost reply: linked=${linked}, acknowledged=${confirmed}`, async (t) => {
    const continuation = {
      operationId: "e".repeat(24),
      assignmentRevision: 7,
      owner: ownerId.toLowerCase(),
      inputVersion: version,
    }
    const base = request()
    Reflect.deleteProperty(base, "expectedVersion")
    const pending = {
      ...base,
      assignmentRevision: 7,
      acceptancePending: true,
      caseCode: "ACCEPTANCE_PENDING",
      allowedActions: ["continueAcceptance"],
      acceptanceContinuation: continuation,
      ...(linked
        ? { handoffSelection: { owner: ownerId.toLowerCase(), revision: 3 } }
        : {}),
    }
    const accepted = {
      ...request(),
      assignmentRevision: 7,
      accepted: true,
      status: "accepted",
      clientEntryId: entryId,
      ...(linked
        ? { handoffSelection: { owner: ownerId.toLowerCase(), revision: 4 } }
        : {}),
    }
    const client = {
      ...card(entryId),
      psychologistId: ownerId,
      therapyRequestId: requestId,
      therapyRequest: { _id: requestId, createdAt: instant },
      sessions: [],
    }
    const bodies: unknown[] = []
    let committed = false
    const h = harness(t, (config, path) => {
      if (config.method === "post") {
        bodies.push(JSON.parse(config.data))
        if (!committed) {
          committed = true
          throw new AxiosError("lost", "ETIMEDOUT", config)
        }
        if (!confirmed)
          return rejectHttp(config, 409, { code: "CONTINUATION_STALE" })
        return { status: linked ? 200 : 201, data: true }
      }
      if (path === `/psychologists/me/clients/${entryId}`) return ok(client)
      if (path === "/therapy-requests/psychologist/me")
        return ok([committed ? accepted : pending])
      if (linked && committed && config.params.revision === 3)
        return rejectHttp(config, 409, { code: "handoff_changed" })
      return ok(committed ? accepted : pending)
    })
    await h.send("/menu", "Мои заявки", "Новые заявки")
    await h.click("row0")
    await h.click("action0")
    assert.equal(bodies.length, 0)
    await h.click("resume")
    assert.equal(bodies.length, 1)
    assert.doesNotMatch(h.messages(), /Заявка принята\./)
    await h.click("repeat")
    assert.deepEqual(bodies, [
      linked
        ? {
            owner: ownerId.toLowerCase(),
            revision: 3,
            action: "accept",
            continuation,
          }
        : { continuation },
      linked
        ? {
            owner: ownerId.toLowerCase(),
            revision: 3,
            action: "accept",
            continuation,
          }
        : { continuation },
    ])
    if (confirmed)
      assert.deepEqual(
        h.screen().items.map((button) => button.text),
        ["Добавить сессию", "Перейти к клиенту"]
      )
    else assert.doesNotMatch(h.messages(), /Заявка принята\./)
  })

describe("linked general management D7", { timeout: 10000 }, () => {
  const generalPath = "/therapy-requests"
  const managePath = `${generalPath}/${requestId}/manage`
  const linked = (assigned = true) => ({
    ...request(requestId, "pending", assigned),
    name: "Изменённое имя",
    descr: "Изменённый запрос",
    assignmentRevision: 7,
    assignedAt: assigned ? instant : null,
    allowedActions: [],
    management: {
      handoffRevision: 3,
      actions: ["transfer", "edit", "close", "delete"],
    } as RequestManagement | undefined,
  })
  const common = (owner: string | null = ownerId) => ({
    context: "general",
    expectedAssignmentRevision: 7,
    expectedCourseVersion: version,
    expectedOwner: owner,
    handoffRevision: 3,
  })
  const read = (path: string, row: ReturnType<typeof linked>) => {
    if (path.endsWith("/attention"))
      return {
        ...ok([structuredClone(row)]),
        headers: { "x-total-count": "1" },
      }
    if (path === generalPath) return ok([structuredClone(row)])
    if (path === "/psychologists")
      return ok([
        makePsychologist({
          _id: otherOwner,
          user: makeUser({ name: "Другой психолог" }),
        }),
      ])
    assert.ok(
      path === `${generalPath}/${requestId}` ||
        path === `${generalPath}/reminders/${requestId}`
    )
    return ok(structuredClone(row))
  }
  const open = async (
    h: ReturnType<typeof harness>,
    queue = "Новые заявки"
  ) => {
    await h.send("/menu", "Заявки", queue)
    await h.click("row0")
  }

  for (const role of [ROLES.ADMIN, ROLES.EDITOR]) {
    for (const queue of ["Новые заявки", "Требуют внимания", "m"]) {
      it(`${role} opens management from ${queue}, with server permissions`, async (t) => {
        const row = linked()
        const h = harness(
          t,
          (config, path) => {
            if (path.includes("/reminders/"))
              assert.deepEqual(config.params, {
                route: "m",
                assignmentRevision: 7,
              })
            return read(path, row)
          },
          [role]
        )
        if (queue === "m") {
          await h.send("/menu")
          await h.clickReminder("m", requestId, 7)
        } else await open(h, queue)
        assert.match(h.screen().text, /Изменённое имя/)
        assert.match(h.screen().text, /Изменённый запрос/)
        assert.deepEqual(
          h.screen().items.map(({ text }) => text),
          [
            "Передать другому психологу",
            "Редактировать заявку",
            "Закрыть до принятия",
            ...(role === ROLES.ADMIN ? ["Удалить заявку от 02.12.2026"] : []),
          ]
        )
        assert.equal(h.writes().length, 0)
      })
    }
  }

  for (const action of ["transfer", "edit", "close", "delete"] as const) {
    it(`dispatches ${action} once with original versions and latest token`, async (t) => {
      const row = linked(false)
      const h = harness(
        t,
        (config, path) => {
          if (config.method !== "get") {
            assert.equal(path, managePath)
            assert.equal(config.method, "post")
            return ok(true)
          }
          return read(path, row)
        },
        [action === "delete" ? ROLES.ADMIN : ROLES.EDITOR]
      )
      await open(h)
      if (action === "transfer")
        await h.send("Передать другому психологу", "Другой психолог")
      if (action === "edit")
        await h.send("Редактировать заявку", "запрос >", "Новый текст")
      if (action === "close" || action === "delete") {
        await h.send(
          action === "close"
            ? "Закрыть до принятия"
            : "Удалить заявку от 02.12.2026"
        )
        if (action === "close") await h.send("Причина закрытия")
        assert.equal(h.writes().length, 0)
        assert.match(
          h.screen().text,
          /Исходное обращение с сайта и его история сохранятся/
        )
        await h.click("confirm")
      }
      const writes = h.writes()
      assert.equal(writes.length, 1)
      assert.deepEqual(writes[0].data, {
        ...common(null),
        action,
        ...(action === "transfer" ? { psychologist: otherOwner } : {}),
        ...(action === "edit" ? { name: row.name, descr: "Новый текст" } : {}),
        ...(action === "close" ? { comment: "Причина закрытия" } : {}),
      })
      const submissionRead = h
        .calls()
        .filter(
          (call) => call.method === "get" && call.url?.endsWith(`/${requestId}`)
        )
        .at(-1)!
      assert.equal(
        (writes[0].headers as { Authorization: string }).Authorization,
        (submissionRead.headers as { Authorization: string }).Authorization
      )
      assert.notEqual(
        (writes[0].headers as { Authorization: string }).Authorization,
        "Bearer BEARER_FOR_4"
      )
      assert.match(h.screen().text, /Новые заявки/)
      await h.send("Подтвердить")
      assert.equal(h.writes().length, 1)
    })
  }

  for (const action of ["close", "delete"] as const) {
    it(`cancels ${action} without a write`, async (t) => {
      const row = linked()
      const h = harness(t, (_config, path) => read(path, row), [ROLES.ADMIN])
      await open(h)
      await h.send(
        action === "close"
          ? "Закрыть до принятия"
          : "Удалить заявку от 02.12.2026"
      )
      if (action === "close") await h.send("Комментарий")
      await h.click("back")
      assert.equal(h.writes().length, 0)
      assert.match(h.screen().text, /Изменённое имя/)
    })
  }

  for (const phase of ["opening", "submission"]) {
    for (const change of [
      "version",
      "assignment",
      "handoff",
      "owner",
      "permission",
      "missing",
    ]) {
      it(`rejects changed ${change} at ${phase}`, async (t) => {
        const row = linked()
        const h = harness(t, (_config, path) => read(path, row), [ROLES.EDITOR])
        if (phase === "opening") await h.send("/menu", "Заявки", "Новые заявки")
        else {
          await open(h)
          await h.send("Редактировать заявку", "запрос >")
        }
        if (change === "version") row.expectedVersion = altVersion
        if (change === "assignment") row.assignmentRevision++
        if (change === "handoff") row.management!.handoffRevision++
        if (change === "owner") {
          row.psychologist = null
          row.psychologistId = null
        }
        if (change === "permission") row.management!.actions = []
        if (change === "missing") delete row.management
        if (phase === "opening") await h.click("row0")
        else await h.send("Не отправлять")
        assert.equal(h.writes().length, 0)
        assert.ok(
          !h.screen().items.some(({ text }) => text === "Редактировать заявку")
        )
      })
    }
  }

  it("rechecks close and delete after confirmation", async (t) => {
    const row = linked()
    const h = harness(t, (_config, path) => read(path, row), [ROLES.ADMIN])
    await open(h)
    await h.send("Удалить заявку от 02.12.2026")
    row.management!.actions = ["close"]
    await h.click("confirm")
    assert.equal(h.writes().length, 0)
    await h.click("row0")
    await h.send("Закрыть до принятия", "Комментарий")
    row.management!.handoffRevision++
    await h.click("confirm")
    assert.equal(h.writes().length, 0)
  })

  for (const result of [
    false,
    "true",
    { status: "archived" },
    "transport",
    "unauthorized",
  ] as const) {
    it(`does not confirm or retry management outcome ${JSON.stringify(
      result
    )}`, async (t) => {
      const row = linked()
      const h = harness(
        t,
        (config, path) => {
          if (config.method === "post") {
            if (result === "transport")
              throw new AxiosError("lost", "ECONNRESET", config)
            if (result === "unauthorized") return rejectHttp(config, 401, {})
            return ok(
              typeof result === "string" ? JSON.stringify(result) : result
            )
          }
          return read(path, row)
        },
        [ROLES.ADMIN]
      )
      await open(h)
      await h.send("Удалить заявку от 02.12.2026")
      await h.click("confirm")
      assert.equal(h.writes().length, 1)
      assert.doesNotMatch(h.messages(), /Заявка удалена\./)
      assert.match(h.messages(), /не подтверждён|ограничен/)
      await h.send("Подтвердить", "/menu")
      assert.equal(h.writes().length, 1)
    })
  }

  it("keeps cleared description, old read-only cards and role-loss recovery safe", async (t) => {
    const row = linked(false)
    row.descr = ""
    const h = harness(t, (_config, path) => read(path, row), [ROLES.ADMIN])
    await open(h)
    assert.doesNotMatch(h.screen().text, /Изменённый запрос|Need help/)
    await h.send("Редактировать заявку", "запрос >")
    h.actor.roles = [ROLES.ACCOUNTANT]
    await h.send("Не сохранять")
    assert.equal(h.writes().length, 0)
    h.actor.roles = [ROLES.ADMIN]
    delete row.management
    await open(h)
    assert.ok(
      !h
        .screen()
        .items.some(({ text }) =>
          /Передать|Редактировать|Удалить|Закрыть/.test(text)
        )
    )
    await h.send("Удалить заявку от 02.12.2026", "Подтвердить")
    assert.equal(h.writes().length, 0)
  })
})
