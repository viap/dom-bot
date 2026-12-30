import assert from "node:assert/strict"
import { describe, it, type TestContext } from "node:test"
import { AxiosError, type InternalAxiosRequestConfig } from "axios"
import { createDomBot } from "@/createDomBot"
import { ROLES } from "@/common/enums/roles"
import type { SessionData } from "@/common/types/sessionData"
import { withMockedApiClient } from "../helpers/apiClientMock"
import { CloningSessionStorage } from "../helpers/cloningSessionStorage"
import {
  entryId,
  ownerId,
  rejectHttp,
  requestId,
  version,
} from "../helpers/courseApi"
import {
  makePsychologist,
  makeTherapyRequest,
  makeUser,
} from "../helpers/fixtures"
import {
  callbackUpdate,
  courseReplyButton,
  installTelegramApiRecorder,
  messageUpdate,
  recordedReplyScreen,
} from "../helpers/telegram"

const second = "f" + entryId.slice(1)
const otherRequest = "1".repeat(24)
const detailVersion = "0".repeat(64)
const sessionKey = "101/201"
const profile = makePsychologist({ _id: ownerId })
const row = {
  ...makeTherapyRequest({ _id: requestId, psychologist: profile }),
  expectedVersion: detailVersion,
  status: "pending",
  allowedActions: ["archive"],
}
const assignment = {
  expectedAssignmentRevision: null,
  expectedCourseVersion: detailVersion,
  expectedOwner: ownerId,
  context: "personal",
} as const
const continuation = {
  operationId: "e".repeat(24),
  assignmentRevision: null,
  owner: ownerId,
  inputVersion: detailVersion,
}
const detail = {
  ...row,
  clientEntryId: null,
  therapyRequestId: requestId,
  psychologistId: ownerId,
  transitionedAt: null,
  history: [
    {
      action: "archive",
      at: "2026-12-01T10:00:00.000Z",
      by: ownerId,
      comment: "PRIVATE_HISTORY",
    },
  ],
}
const unfinished = {
  ...makeTherapyRequest({ _id: requestId, psychologist: profile }),
  status: "pending",
  caseCode: "ACCEPTANCE_PENDING",
  acceptanceContinuation: continuation,
  acceptancePending: true,
  allowedActions: ["continueAcceptance"],
}
const challenge = {
  statusCode: 409,
  code: "CHOICE_REQUIRED",
  targetId: requestId,
  clientEntryIds: [entryId, second],
  expectedVersion: version,
  modes: ["attach", "separate"],
}
const roster = [second, entryId].map((clientEntryId) => ({
  clientEntryId,
  user: makeUser({ name: "Одинаковое имя" }),
  descr: "PRIVATE_NEIGHBOR",
}))
const formName = "  Synthetic client  "
const formNote = "PRIVATE_FORM_NOTE"
type Response = { status: number; data: unknown }
type Handler = (config: InternalAxiosRequestConfig) => Response
const created = { status: 201, data: true }
const ok = (data: unknown) => ({ status: 200, data })
const timeout = (config: InternalAxiosRequestConfig): never => {
  throw new AxiosError("PRIVATE_DIAGNOSTIC", "ETIMEDOUT", config)
}

function harness(
  t: TestContext,
  mutate: Handler,
  readDetail: Handler = () => ok(detail),
  pending = false
) {
  const before = process.env.API_URL
  process.env.API_URL = "http://stage4b.test"
  const mock = withMockedApiClient((config) => {
    const path = new URL(config.url!).pathname
    if (path.startsWith("/application-messages")) return ok({ threads: [] })
    if (config.method === "post") return mutate(config)
    if (path === "/therapy-requests/psychologist/me")
      return ok([pending ? unfinished : row])
    if (path === "/psychologists/me/clients") return ok(roster)
    if (
      path === "/therapy-requests/" + requestId ||
      path === "/therapy-requests/" + otherRequest
    )
      return readDetail(config)
    throw new Error("Unexpected test route " + path)
  })
  t.after(() => {
    mock.restore()
    if (before === undefined) delete process.env.API_URL
    else process.env.API_URL = before
  })
  const storage = new CloningSessionStorage<SessionData>()
  const actor = { role: ROLES.PSYCHOLOGIST }
  let updateId = 0
  const bot = createDomBot({
    token: "123:test",
    sessionStorage: storage,
    botConfig: {
      botInfo: {
        id: 123,
        first_name: "Synthetic",
        is_bot: true,
        username: "synthetic_bot",
        can_join_groups: false,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
      },
    },
    authMiddleware: async (ctx, next) => {
      ctx.session.user = makeUser({ roles: [actor.role] })
      ctx.session.token = "test-" + ctx.update.update_id
      if (actor.role === ROLES.PSYCHOLOGIST) ctx.session.psychologist = profile
      else delete ctx.session.psychologist
      await next()
    },
  })
  const telegram = installTelegramApiRecorder(bot)
  const send = async (...texts: string[]) => {
    for (const text of texts)
      await bot.handleUpdate(messageUpdate(text, { updateId: ++updateId }))
  }
  const requests = () =>
    mock.calls.filter(
      (call) =>
        call.method === "post" && !call.url?.includes("/application-messages")
    )
  const screen = (id?: number) =>
    recordedReplyScreen(telegram.byMethod("sendMessage"), id)
  const click = async (action: string, id = screen().id, fromId = 101) => {
    await bot.handleUpdate(
      messageUpdate(courseReplyButton(screen(id), action), {
        updateId: ++updateId,
        from: { id: fromId },
      })
    )
  }
  const legacyClick = async (action: string, id = screen().id) => {
    await bot.handleUpdate(
      callbackUpdate("course:" + action, {
        messageId: id,
        updateId: ++updateId,
      })
    )
  }
  const openManual = () => send("/menu", "Мои клиенты", "Добавить клиента")
  const fill = async () => {
    await openManual()
    await send(formName, formNote)
  }
  const openAccept = async () => {
    await send("/menu", "Мои заявки", "Новые заявки")
    await click("row0")
    await click("action0")
  }
  const texts = () =>
    telegram
      .byMethod("sendMessage")
      .map((call) => String(call.payload.text))
      .join("\n")
  return {
    click,
    legacyClick,
    send,
    screen,
    openManual,
    fill,
    openAccept,
    requests,
    texts,
    mock,
    telegram,
    storage,
    actor,
  }
}

describe(
  "private course forms through the Telegram menu",
  { timeout: 10000 },
  () => {
    for (const action of ["entry1", "separate", "back"] as const) {
      it("uses the displayed choice: " + action, async (t) => {
        const h = harness(t, (c) =>
          JSON.parse(c.data || "{}")?.mode
            ? created
            : rejectHttp(c, 409, challenge)
        )
        await h.openAccept()
        const menu = h.screen()
        assert.deepEqual(
          menu.buttons.slice(0, 2).map((b) => b.text),
          ["Одинаковое имя · № 1", "Одинаковое имя · № 2"]
        )
        assert.deepEqual(
          h.requests().map((c) => c.data),
          [assignment]
        )
        for (const button of menu.buttons) {
          assert.doesNotMatch(button.text, /PRIVATE|BEARER/i)
        }
        await h.click("entry0", menu.id, 999)
        await h.click(action, menu.id)
        if (action !== "back") {
          const confirmation = h.screen()
          assert.match(confirmation.text, /Заявка «Client Request»/)
          if (action === "entry1")
            assert.match(confirmation.text, /Одинаковое имя · № 2/)
          await h.legacyClick("confirm", menu.id)
          assert.match(
            String(
              h.telegram.byMethod("answerCallbackQuery").at(-1)?.payload.text
            ),
            /устарела/
          )
          assert.equal(h.requests().length, 1)
          await h.click("confirm", confirmation.id)
          await h.click("confirm", confirmation.id)
          const body =
            action === "entry1"
              ? {
                  mode: "attach",
                  clientEntryId: second,
                  expectedVersion: version,
                }
              : { mode: "separate", expectedVersion: version }
          assert.deepEqual(
            h.requests().map((c) => c.data),
            [assignment, { ...body, ...assignment }]
          )
          assert.ok(
            h
              .requests()
              .every((c) => c.url?.endsWith("/" + requestId + "/accept"))
          )
          assert.match(h.texts(), /Заявка принята/)
        } else assert.equal(h.requests().length, 1)
        assert.doesNotMatch(
          JSON.stringify(h.storage.read(sessionKey)),
          /PRIVATE_HISTORY|PRIVATE_NEIGHBOR/
        )
        const acknowledgements = h.telegram
          .byMethod("answerCallbackQuery")
          .map((x) => x.payload.callback_query_id)
        assert.equal(new Set(acknowledgements).size, acknowledgements.length)
      })
    }

    for (const code of [
      "CHOICE_STALE",
      "VERSION_STALE",
      "CHOICE_CONFLICT",
      "COURSE_ARCHIVED",
      "forbidden",
    ]) {
      it("closes the confirmation and refreshes after " + code, async (t) => {
        const h = harness(t, (c) =>
          !JSON.parse(c.data || "{}")?.mode
            ? rejectHttp(c, 409, challenge)
            : rejectHttp(c, code === "forbidden" ? 403 : 409, {
                statusCode: 409,
                code,
                message: "PRIVATE_DIAGNOSTIC",
              })
        )
        await h.openAccept()
        await h.click("entry1")
        const id = h.screen().id
        await h.click("confirm", id)
        await h.click("confirm", id)
        assert.equal(h.requests().length, 2)
        assert.equal(
          h.requests()[1].data &&
            (h.requests()[1].data as { expectedVersion: string })
              .expectedVersion,
          version
        )
        assert.equal(h.mock.calls.at(-1)?.method, "get")
        assert.doesNotMatch(h.texts(), /PRIVATE_DIAGNOSTIC|Заявка принята\./)
        if (code === "CHOICE_CONFLICT")
          assert.match(h.texts(), /другое решение/)
      })
    }

    for (const change of ["reassigned", "archived"]) {
      it(
        "does not disclose the old choice or POST after the request is " +
          change,
        async (t) => {
          let changed = false
          const h = harness(
            t,
            (c) => rejectHttp(c, 409, challenge),
            () =>
              ok(
                changed
                  ? {
                      ...detail,
                      ...(change === "reassigned"
                        ? { psychologistId: otherRequest }
                        : { status: "archived" }),
                    }
                  : detail
              )
          )
          await h.openAccept()
          changed = true
          const offset = h.telegram.calls.length
          await h.click("entry1")
          assert.equal(h.requests().length, 1)
          assert.doesNotMatch(
            JSON.stringify(h.telegram.calls.slice(offset)),
            new RegExp(second + "|PRIVATE_NEIGHBOR")
          )
          assert.match(h.texts(), /изменилась|недоступна/)
        }
      )
    }

    it("confirms a pending request from its own guarded detail before a separately confirmed continuation", async (t) => {
      const h = harness(
        t,
        () => created,
        () => ok(unfinished),
        true
      )
      await h.openAccept()
      assert.deepEqual(h.requests(), [])
      const id = h.screen().id
      await h.click("resume")
      await h.click("resume", id)
      assert.deepEqual(
        h.requests().map((c) => c.data),
        [{ continuation }]
      )
      assert.match(h.texts(), /Заявка принята/)
    })

    it("reads visible acceptance after a lost response without sending another command", async (t) => {
      let committed = false
      const h = harness(
        t,
        (c) => {
          committed = true
          return timeout(c)
        },
        () =>
          ok(
            committed
              ? { ...detail, accepted: true, status: "accepted" }
              : detail
          )
      )
      await h.openAccept()
      assert.match(h.texts(), /отображается как принятая/)
      assert.doesNotMatch(h.texts(), /Заявка принята\./)
      assert.equal(h.requests().length, 1)
    })

    it("honors a role withdrawal before confirmation", async (t) => {
      const h = harness(t, (c) => rejectHttp(c, 409, challenge))
      await h.openAccept()
      await h.click("entry1")
      h.actor.role = ROLES.ACCOUNTANT
      const count = h.telegram.calls.length
      await h.click("confirm")
      assert.equal(h.requests().length, 1)
      assert.doesNotMatch(
        JSON.stringify(h.telegram.calls.slice(count)),
        new RegExp(second + "|PRIVATE|Одинаковое")
      )
    })

    it("rereads the selected request after ACTIVE_COURSE without retrying", async (t) => {
      const h = harness(t, (config) =>
        rejectHttp(config, 409, {
          statusCode: 409,
          code: "ACTIVE_COURSE",
          targetId: requestId,
        })
      )
      await h.openAccept()
      const writes = h.requests()
      assert.equal(writes.length, 1)
      assert.deepEqual(writes[0].data, assignment)
      const path = "/therapy-requests/" + requestId
      assert.ok(writes[0].url?.endsWith(path + "/accept"))
      const after = h.mock.calls.slice(h.mock.calls.indexOf(writes[0]) + 1)
      assert.ok(after.some((c) => c.method === "get" && c.url?.endsWith(path)))
      assert.match(
        h.texts(),
        /У этого клиента уже открыт курс\. Заявка открыта\./
      )
      assert.doesNotMatch(h.texts(), /Заявка принята\./)
    })

    it("shows a completed result only for true", async (t) => {
      const h = harness(t, () => created)
      await h.openAccept()
      assert.deepEqual(
        h.requests().map((c) => c.data),
        [assignment]
      )
      assert.match(h.texts(), /Заявка принята\./)
    })

    it("offers operation-bound continuation only while authorized detail still identifies unfinished acceptance", async (t) => {
      let active = true
      const h = harness(
        t,
        () => created,
        () => ok(active ? unfinished : detail),
        true
      )
      await h.openAccept()
      assert.deepEqual(h.requests(), [])
      assert.ok(h.screen().items.some((b) => b.text === "Продолжить принятие"))
      active = false
      await h.click("resume")
      assert.deepEqual(h.requests(), [])
      assert.match(h.texts(), /изменилась/)
    })

    for (const variant of [
      "timeout",
      "busy-same",
      "busy-other",
      "busy-restore",
      "busy-missing",
    ] as const) {
      it("preserves the acceptance command after " + variant, async (t) => {
        let submitted = false
        const h = harness(
          t,
          (c) => {
            if (submitted) return created
            if (!JSON.parse(c.data || "{}")?.mode)
              return rejectHttp(c, 409, challenge)
            submitted = true
            if (variant === "timeout") return timeout(c)
            const hint =
              variant === "busy-missing"
                ? {}
                : {
                    resumeRequestId:
                      variant === "busy-same" ? requestId : otherRequest,
                  }
            return rejectHttp(c, 409, {
              statusCode: 409,
              code: "OPENING_BUSY",
              targetId: ownerId,
              ...hint,
              ...(variant === "busy-restore" && { resumeAction: "restore" }),
            })
          },
          (c) =>
            !submitted
              ? ok(detail)
              : variant === "busy-restore"
              ? ok({
                  ...detail,
                  _id: otherRequest,
                  therapyRequestId: otherRequest,
                  status: "archived",
                  allowedActions: ["restore"],
                  resumeTransition: {
                    action: "restore",
                    expectedVersion: detailVersion,
                  },
                })
              : ok({
                  ...(variant === "busy-other" || variant === "busy-missing"
                    ? detail
                    : unfinished),
                  _id: c.url?.endsWith(otherRequest) ? otherRequest : requestId,
                })
        )
        await h.openAccept()
        await h.click("entry1")
        await h.click("confirm")
        assert.equal(h.requests().length, 2)
        if (variant === "timeout" || variant === "busy-same") {
          await h.click("resume")
          assert.deepEqual(
            h.requests().map((c) => c.data),
            [
              assignment,
              {
                mode: "attach",
                clientEntryId: second,
                expectedVersion: version,
                ...assignment,
              },
              { continuation },
            ]
          )
        } else {
          assert.deepEqual(
            h.screen().buttons.map((b) => b.text),
            ["Назад", "Основное меню"]
          )
          assert.deepEqual(
            h.mock.calls
              .slice(-1)
              .map((c) => [c.method, new URL(c.url!).pathname]),
            [["get", "/therapy-requests/" + requestId]]
          )
          assert.equal(h.requests().length, 2)
        }
      })
    }
  }
)

describe("confirmed manual client form", { timeout: 10000 }, () => {
  it("binds one key to the confirmed form, survives a lost write acknowledgement and a lost Bot session write", async (t) => {
    let committed = false
    const h = harness(t, (c) => {
      if (committed) return created
      committed = true
      return timeout(c)
    })
    await h.fill()
    const before = h.storage.read(sessionKey)!
    assert.match(before.manualClientForm?.operationId ?? "", /^[0-9a-f]{24}$/)
    assert.equal(before.manualClientForm?.descr, formNote)
    const first = h.screen()
    assert.equal(before.manualClientForm?.submission, "draft")
    assert.match(first.rawText, /\r\n\r\n\*Имя\*:[^\r]+\r\n\*Описание\*:/)
    assert.equal(first.items.length, 1)
    assert.equal(first.items[0].text, "Создать карточку")
    await h.click("create")
    const recovery = h.screen()
    assert.match(recovery.text, /не удалось подтвердить/)
    await h.click("create", first.id)
    const [write] = h.requests()
    assert.equal(h.requests().length, 1)
    const body = write.data as { operationId: string }
    assert.match(body.operationId, /^[0-9a-f]{24}$/)
    assert.deepEqual(body, {
      name: formName,
      descr: formNote,
      operationId: body.operationId,
    })
    assert.equal(
      h.storage.read(sessionKey)?.manualClientForm?.operationId,
      body.operationId
    )
    assert.doesNotMatch(
      JSON.stringify(recovery.buttons),
      /PRIVATE|Synthetic|[\da-f]{24}/
    )
    // Restore exactly what was durable before the POST. The original server
    // commit still exists; the next Bot entry must recover the same command.
    h.storage.write(sessionKey, before)
    await h.openManual()
    await h.click("repeat")
    await h.click("repeat", recovery.id)
    assert.deepEqual(
      h.requests().map((c) => c.data),
      [body, body]
    )
    assert.match(h.texts(), /Добавлен новый клиент/)
    assert.equal(h.storage.read(sessionKey)?.manualClientForm, undefined)
    await h.fill()
    await h.click("create")
    assert.notEqual(
      (h.requests()[2].data as typeof body).operationId,
      body.operationId
    )
  })

  it("accepts an explicit exact retry on the original screen with the current callback credential", async (t) => {
    let tries = 0
    const h = harness(t, (c) => (++tries === 1 ? timeout(c) : created))
    await h.fill()
    await h.click("create")
    await h.click("repeat")
    assert.equal(h.requests().length, 2)
    assert.deepEqual(h.requests()[0].data, h.requests()[1].data)
    assert.notDeepEqual(h.requests()[0].headers, h.requests()[1].headers)
  })

  it("recovers from repeated rate limits and re-entry using the original confirmed form", async (t) => {
    let tries = 0
    const h = harness(t, (c) =>
      ++tries < 4 ? rejectHttp(c, 429, { statusCode: 429 }) : created
    )
    await h.fill()
    await h.click("create")
    const body = h.requests()[0].data
    assert.match(h.screen().text, /Слишком много запросов/)
    await h.click("repeat")
    assert.match(h.screen().text, /Слишком много запросов/)
    await h.click("back")
    await h.openManual()
    assert.match(h.screen().text, /отклонена из-за лимита/)
    assert.doesNotMatch(h.screen().text, /не удалось подтвердить/)
    assert.deepEqual(
      h.requests().map((c) => c.data),
      [body, body]
    )
    assert.equal(
      h.storage.read(sessionKey)?.manualClientForm?.submission,
      "rateLimited"
    )
    await h.click("repeat")
    await h.click("repeat")
    assert.deepEqual(
      h.requests().map((c) => c.data),
      Array(4).fill(body)
    )
    assert.match(h.texts(), /Добавлен новый клиент/)
    assert.equal(h.storage.read(sessionKey)?.manualClientForm, undefined)
  })

  it("retains the original command when an ambiguous attempt is followed by a rate limit", async (t) => {
    let tries = 0
    const h = harness(t, (c) => {
      if (++tries === 1) return timeout(c)
      if (tries === 2) return rejectHttp(c, 429, { statusCode: 429 })
      return created
    })
    await h.fill()
    await h.click("create")
    assert.match(h.screen().text, /не удалось подтвердить/)
    await h.click("repeat")
    assert.match(h.screen().text, /Слишком много запросов/)
    assert.match(h.screen().text, /не удалось подтвердить/)
    await h.click("back")
    await h.openManual()
    await h.click("repeat")
    assert.deepEqual(
      h.requests().map((c) => c.data),
      Array(3).fill(h.requests()[0].data)
    )
  })

  for (const [status, code] of [
    [400],
    [401],
    [403],
    [404],
    [409, "ACTIVE_COURSE"],
    [409, "CHOICE_STALE"],
  ] as const) {
    it(
      "recovers from a definitive rejection after 429 and re-entry: " +
        (code ?? status),
      async (t) => {
        let attempt = 0
        const h = harness(t, (c) => {
          switch (++attempt) {
            case 1:
              return rejectHttp(c, 429, { statusCode: 429 })
            case 2:
              return rejectHttp(c, status, { statusCode: status, code })
            default:
              return created
          }
        })
        await h.fill()
        await h.click("create")
        const original = h.requests()[0].data
        await h.click("back")
        await h.openManual()
        assert.doesNotMatch(h.screen().text, /не удалось подтвердить/)
        await h.click("repeat")
        assert.deepEqual(
          h.requests().map(({ data }) => data),
          [original, original]
        )
        assert.equal(h.storage.read(sessionKey)?.manualClientForm, undefined)
        await h.fill()
        await h.click("create")
        assert.notEqual(
          (h.requests()[2].data as { operationId: string }).operationId,
          (original as { operationId: string }).operationId
        )
        assert.match(h.texts(), /Добавлен новый клиент/)
      }
    )
  }

  it("offers explicit cancellation of a definitively rate-limited command", async (t) => {
    const h = harness(t, (c) => rejectHttp(c, 429, { statusCode: 429 }))
    await h.fill()
    await h.click("create")
    await h.click("back")
    await h.openManual()
    assert.ok(h.screen().buttons.some(({ text }) => text === "Отменить форму"))
    await h.send("Отменить форму")
    assert.equal(h.storage.read(sessionKey)?.manualClientForm, undefined)
    assert.equal(h.requests().length, 1)
    await h.fill()
    assert.notEqual(
      h.storage.read(sessionKey)?.manualClientForm?.operationId,
      (h.requests()[0].data as { operationId: string }).operationId
    )
  })

  it("recognizes a lost attempt after a recorded 429 before allowing cancellation or re-entry", async (t) => {
    let tries = 0
    const h = harness(t, (c) => {
      if (++tries === 1) return rejectHttp(c, 429, { statusCode: 429 })
      if (tries === 2) return timeout(c)
      return rejectHttp(c, 409, { statusCode: 409, code: "CHOICE_STALE" })
    })
    await h.fill()
    await h.click("create")
    const before = h.storage.read(sessionKey)!
    const rateLimitedScreen = h.screen()
    await h.click("repeat")
    h.storage.write(sessionKey, before)
    // This is the old cancellation screen, restored by the lost session write.
    await h.send("Отменить форму")
    assert.equal(h.requests().length, 2)
    assert.match(h.texts(), /не удалось подтвердить/)
    assert.ok(h.storage.read(sessionKey)?.manualClientForm)
    h.storage.write(sessionKey, before)
    await h.openManual()
    assert.notEqual(h.screen().id, rateLimitedScreen.id)
    assert.match(h.screen().text, /не удалось подтвердить/)
    assert.ok(h.screen().buttons.every(({ text }) => text !== "Отменить форму"))
    await h.click("repeat")
    assert.deepEqual(
      h.requests().map(({ data }) => data),
      Array(3).fill(h.requests()[0].data)
    )
    assert.equal(
      h.storage.read(sessionKey)?.manualClientForm?.submission,
      "reviewRequired"
    )
  })

  it("retains an ambiguous command through authorization rejection and allows an authorized exact retry", async (t) => {
    let tries = 0
    const h = harness(t, (c) => {
      if (++tries === 1) return timeout(c)
      if (tries === 2) return rejectHttp(c, 403, { statusCode: 403 })
      return created
    })
    await h.fill()
    await h.click("create")
    await h.click("repeat")
    assert.equal(
      h.storage.read(sessionKey)?.manualClientForm?.submission,
      "uncertain"
    )
    await h.openManual()
    assert.match(h.screen().text, /не удалось подтвердить/)
    await h.click("repeat")
    assert.deepEqual(
      h.requests().map(({ data }) => data),
      Array(3).fill(h.requests()[0].data)
    )
    assert.equal(h.storage.read(sessionKey)?.manualClientForm, undefined)
  })

  it("requires explicit exact retry after an unconfirmed success response", async (t) => {
    let tries = 0
    const h = harness(t, () =>
      ++tries === 1 ? { status: 201, data: false } : created
    )
    await h.fill()
    await h.click("create")
    assert.match(h.screen().text, /не удалось подтвердить/)
    await h.click("back")
    await h.openManual()
    assert.equal(h.requests().length, 1)
    await h.click("repeat")
    assert.deepEqual(h.requests()[0].data, h.requests()[1].data)
  })

  for (const [code, feedback] of [
    ["MANUAL_COMMAND_REPLAY", /Проверьте результат предыдущего добавления/],
    ["ENTRY_AMBIGUOUS", /Не удалось однозначно определить карточку/],
    ["ACCEPTANCE_PENDING", /не удалось подтвердить/],
    ["IDENTITY_UNCONFIRMED", /не удалось подтвердить/],
  ] as const) {
    it(
      "keeps the command and shows read-only escalation after " + code,
      async (t) => {
        const h = harness(t, (c) =>
          rejectHttp(c, 409, { statusCode: 409, code, targetId: ownerId })
        )
        await h.fill()
        await h.click("create")
        const original =
          h.storage.read(sessionKey)?.manualClientForm?.operationId
        assert.match(h.texts(), feedback)
        assert.deepEqual(
          h.screen().buttons.map((b) => b.text),
          ["Назад", "Основное меню"]
        )
        await h.click("back")
        await h.openManual()
        assert.equal(h.requests().length, 1)
        assert.equal(
          h.storage.read(sessionKey)?.manualClientForm?.operationId,
          original
        )
        assert.equal(
          h.storage.read(sessionKey)?.manualClientForm?.submission,
          code === "ACCEPTANCE_PENDING" ? "pending" : "reviewRequired"
        )
      }
    )
  }

  it("allows a corrected form after a first validation rejection", async (t) => {
    let tries = 0
    const h = harness(t, (c) =>
      ++tries === 1 ? rejectHttp(c, 400, { statusCode: 400 }) : created
    )
    await h.fill()
    await h.click("create")
    assert.match(h.texts(), /заполните форму заново/)
    assert.equal(h.storage.read(sessionKey)?.manualClientForm, undefined)
    await h.fill()
    await h.click("create")
    assert.notEqual(
      (h.requests()[0].data as { operationId: string }).operationId,
      (h.requests()[1].data as { operationId: string }).operationId
    )
  })

  it("keeps the first form when an exact retry receives a different refusal", async (t) => {
    let first = true
    const h = harness(t, (c) => {
      if (first) {
        first = false
        return timeout(c)
      }
      return rejectHttp(c, 400, { message: "PRIVATE_DIAGNOSTIC" })
    })
    await h.fill()
    await h.click("create")
    const original = h.storage.read(sessionKey)?.manualClientForm?.operationId
    await h.click("repeat")
    assert.equal(
      h.storage.read(sessionKey)?.manualClientForm?.operationId,
      original
    )
    assert.deepEqual(
      h.screen().buttons.map((b) => b.text),
      ["Назад", "Основное меню"]
    )
  })

  it("refuses changed saved input under the same form identity on re-entry", async (t) => {
    const h = harness(t, timeout)
    await h.fill()
    await h.click("create")
    const stored = h.storage.read(sessionKey)!
    assert.ok(stored.manualClientForm?.operationId)
    stored.manualClientForm.descr = "changed after confirmation"
    h.storage.write(sessionKey, stored)
    await h.openManual()
    assert.equal(h.requests().length, 1)
    assert.match(h.texts(), /Форма изменилась/)
  })

  for (const hint of [
    undefined,
    { resumeRequestId: otherRequest },
    { resumeRequestId: otherRequest, resumeAction: "archive" },
    { resumeRequestId: "malformed" },
  ]) {
    it(
      "keeps a busy manual form read-only: " + JSON.stringify(hint),
      async (t) => {
        const h = harness(
          t,
          (c) =>
            rejectHttp(c, 409, {
              statusCode: 409,
              code: "OPENING_BUSY",
              targetId: ownerId,
              ...hint,
            }),
          () =>
            ok({
              ...detail,
              _id: otherRequest,
              therapyRequestId: otherRequest,
              resumeTransition: { action: "archive", expectedVersion: version },
            })
        )
        await h.fill()
        await h.click("create")
        const body = h.requests()[0].data
        const path =
          hint?.resumeRequestId === otherRequest
            ? "/therapy-requests/" + otherRequest
            : "/psychologists/me/clients"
        if (hint?.resumeRequestId === otherRequest)
          assert.ok(h.mock.calls.at(-1)?.url?.endsWith(path))
        else assert.ok(h.mock.calls.at(-1)?.url?.endsWith(path))
        assert.deepEqual(
          h.screen().buttons.map((b) => b.text),
          ["Назад", "Основное меню"]
        )
        await h.click("back")
        await h.openManual()
        assert.ok(h.mock.calls.at(-1)?.url?.endsWith(path))
        assert.deepEqual(
          h.requests().map((c) => c.data),
          [body]
        )
        assert.equal(
          h.storage.read(sessionKey)?.manualClientForm?.submission,
          "openingBusy"
        )
      }
    )
  }

  it("discards an unsubmitted form and closes its creation action", async (t) => {
    const h = harness(t, () => created)
    await h.openManual()
    await h.send(formName, formNote)
    const first = h.screen().id
    await h.click("back")
    await h.click("create", first)
    assert.equal(h.storage.read(sessionKey)?.manualClientForm, undefined)
    assert.deepEqual(h.requests(), [])
  })
})
