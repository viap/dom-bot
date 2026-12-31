import { AxiosError } from "axios"
import { safeCourseExternal } from "@/api/common/courseOutcome"
import { transitionCourse } from "@/api/common/transitionCourse"
import {
  getClientDetail,
  editClientEntry,
  deleteClientEntry,
} from "@/api/controllerPsychologists/clientEntry"
import { getPsychologistClients } from "@/api/controllerPsychologists/getPsychologistClients"
import { addNewClient } from "@/api/controllerPsychologists/addNewClient"
import { getTherapyRequest } from "@/api/controllerTherapyRequests/getTherapyRequest"
import { getPsychologistTherapyRequests } from "@/api/controllerTherapyRequests/getPsychologistTherapyRequests"
import { acceptTherapyRequest } from "@/api/controllerTherapyRequests/acceptTherapyRequest"
import { readOpeningBusy } from "@/api/controllerTherapyRequests/readOpeningBusy"
import { addTherapySession } from "@/api/controllerTherapySessions/addTherapySession"
import { getTherapySession } from "@/api/controllerTherapySessions/getTherapySessions"
import {
  requestId,
  entryId,
  ownerId,
  userId,
  operationId,
  version,
  instant,
  receipt,
  rejectHttp,
} from "../helpers/courseApi"
import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it } from "node:test"
import { isValidToken } from "@/api/controllerAuth/isValidToken"
import { loginByTelegram } from "@/api/controllerAuth/loginByTelegram"
import { getPsychologist } from "@/api/controllerPsychologists/getPsychologist"
import { getUser } from "@/api/controllerUsers/getUser"
import { createNotification } from "@/api/controllerNotifications/createNotification"
import { getAllTherapyRequests } from "@/api/controllerTherapyRequests/getAllTherapyRequests"
import { NOTIFICATION_TYPES } from "@/common/enums/notificationTypes"
import { ROLES } from "@/common/enums/roles"
import { makeContext, makeFakeConversation } from "../helpers/fakeConversation"
import {
  makePsychologist,
  makeTherapyRequest,
  makeUser,
} from "../helpers/fixtures"
import { withMockedApiClient } from "../helpers/apiClientMock"
import { DEFAULT_GET_TIMEOUT_MS } from "@/api/common/getRequest"

describe("dom-api client boundary", () => {
  let originalApiUrl: string | undefined
  let originalClientName: string | undefined
  let originalClientPassword: string | undefined

  beforeEach(() => {
    originalApiUrl = process.env.API_URL
    originalClientName = process.env.API_CLIENT_NAME
    originalClientPassword = process.env.API_CLIENT_PASSWORD
    process.env.API_URL = "http://dom-api.test"
    process.env.API_CLIENT_NAME = "bot-client"
    process.env.API_CLIENT_PASSWORD = "bot-password"
  })

  afterEach(() => {
    process.env.API_URL = originalApiUrl
    process.env.API_CLIENT_NAME = originalClientName
    process.env.API_CLIENT_PASSWORD = originalClientPassword
  })

  it("constructs Telegram login payload without real network calls", async () => {
    const mock = withMockedApiClient(() => ({
      status: 200,
      data: { auth_token: "new-token" },
    }))

    try {
      const result = await loginByTelegram(makeContext(), {
        id: "101",
        is_bot: false,
        first_name: "Test",
        last_name: "User",
        username: "test_user",
      })

      assert.equal(result.auth_token, "new-token")
      assert.equal(mock.calls[0].method, "post")
      assert.equal(mock.calls[0].url, "http://dom-api.test/auth/login/telegram")
      assert.deepEqual(mock.calls[0].data, {
        apiClient: { name: "bot-client", password: "bot-password" },
        telegram: {
          id: "101",
          username: "test_user",
          first_name: "Test",
          last_name: "User",
        },
      })
    } finally {
      mock.restore()
    }
  })

  it("sends bearer headers and maps user responses", async () => {
    const user = makeUser({ roles: [ROLES.EDITOR] })
    const mock = withMockedApiClient(() => ({ status: 200, data: user }))

    try {
      const ctx = makeContext({ session: { token: "auth-token" } })
      const result = await getUser(ctx)

      assert.deepEqual(result, user)
      assert.equal(mock.calls[0].url, "http://dom-api.test/users/me")
      assert.equal(mock.calls[0].timeout, DEFAULT_GET_TIMEOUT_MS)
      assert.equal(
        (mock.calls[0].headers as { Authorization?: string }).Authorization,
        "Bearer auth-token"
      )
    } finally {
      mock.restore()
    }
  })

  it("lets auth/profile callers override the default GET timeout", async () => {
    const mock = withMockedApiClient(() => ({
      status: 200,
      data: makeUser(),
    }))

    try {
      await getUser(makeContext(), "me", { timeout: 10_000 })

      assert.equal(mock.calls[0].timeout, 10_000)
    } finally {
      mock.restore()
    }
  })

  it("normalizes an empty psychologist response to null", async () => {
    const mock = withMockedApiClient(() => ({ status: 200, data: "" }))

    try {
      const result = await getPsychologist(makeContext())

      assert.equal(result, null)
    } finally {
      mock.restore()
    }
  })

  it("passes query params for therapy request list calls", async () => {
    const mock = withMockedApiClient(() => ({
      status: 200,
      data: [makeTherapyRequest()],
    }))

    try {
      await getAllTherapyRequests(makeContext(), { accepted: false })

      assert.equal(mock.calls[0].url, "http://dom-api.test/therapy-requests")
      assert.deepEqual(mock.calls[0].params, { accepted: false })
    } finally {
      mock.restore()
    }
  })

  it("constructs notification create payloads", async () => {
    const mock = withMockedApiClient(() => ({
      status: 200,
      data: { _id: "notification-1" },
    }))

    try {
      await createNotification(makeContext(), {
        title: "Title",
        message: "Body",
        messageEntities: [],
        roles: [ROLES.EDITOR],
        type: NOTIFICATION_TYPES.MESSAGE,
      })

      assert.equal(mock.calls[0].method, "post")
      assert.equal(mock.calls[0].url, "http://dom-api.test/notifications")
      assert.equal((mock.calls[0].data as { title: string }).title, "Title")
      assert.equal(mock.calls[0].timeout, 0)
    } finally {
      mock.restore()
    }
  })

  it("maps token validation transport failures to false", async () => {
    const mock = withMockedApiClient(() => {
      throw new Error("network down")
    })

    try {
      const valid = await isValidToken(
        makeContext({ session: { token: "stale-token" } })
      )

      assert.equal(valid, false)
    } finally {
      mock.restore()
    }
  })
})

describe("course HTTP contract", () => {
  const ctx = makeContext({ session: { token: "owner-token" } })
  const conversation = makeFakeConversation() as never
  const root = "http://course-api.test"
  let originalUrl: string | undefined
  beforeEach(() => {
    originalUrl = process.env.API_URL
    process.env.API_URL = root
  })
  afterEach(() => {
    if (originalUrl === undefined) delete process.env.API_URL
    else process.env.API_URL = originalUrl
  })

  it("uses actor-scoped queues, exact entries and private detail with nullable identities", async (t) => {
    const request = makeTherapyRequest({ _id: requestId })
    const pending = {
      ...request,
      status: "pending",
      transitionedAt: null,
      expectedVersion: version,
      allowedActions: ["archive"],
      psychologistId: null,
      clientEntryId: null,
      therapyRequestId: requestId,
      history: [],
    }
    const card = {
      descr: "",
      user: makeUser({ _id: userId }),
      status: "active",
      allowedActions: ["archive"],
      expectedVersion: version,
      transitionedAt: null,
      clientEntryId: entryId,
      psychologistId: ownerId,
      therapyRequestId: null,
      sessions: [{ _id: operationId, duration: 30, dateTime: 123 }],
      personHours: 9.5,
    }
    const mock = withMockedApiClient((config) => {
      if (config.method !== "get") return { status: 200, data: true }
      if (config.url === root + "/therapy-requests/" + requestId)
        return { status: 200, data: pending }
      if (config.url?.endsWith("/clients/" + entryId))
        return { status: 200, data: card }
      return { status: 200, data: [] }
    })
    t.after(mock.restore)
    assert.deepEqual(await getPsychologistClients(ctx), [])
    await getPsychologistClients(ctx, "me", { status: "archived" })
    await getAllTherapyRequests(ctx, { status: "archived" })
    await getPsychologistTherapyRequests(ctx, { accepted: false })
    await getPsychologistTherapyRequests(
      ctx,
      { accepted: true, status: "archived" },
      ownerId
    )
    assert.deepEqual(await getTherapyRequest(ctx, requestId), pending)
    assert.deepEqual(await getClientDetail(ctx, entryId), card)
    assert.equal(await editClientEntry(ctx, entryId, { descr: "edited" }), true)
    assert.equal(await deleteClientEntry(ctx, entryId), true)
    assert.deepEqual(
      mock.calls.map((c) => [c.method, c.url?.slice(root.length), c.params]),
      [
        ["get", "/psychologists/me/clients", undefined],
        ["get", "/psychologists/me/clients", { status: "archived" }],
        ["get", "/therapy-requests", { status: "archived" }],
        ["get", "/therapy-requests/psychologist/me", { accepted: false }],
        [
          "get",
          "/therapy-requests/psychologist/" + ownerId,
          { accepted: true, status: "archived" },
        ],
        ["get", "/therapy-requests/" + requestId, undefined],
        ...["get", "put", "delete"].map((method) => [
          method,
          "/psychologists/me/clients/" + entryId,
          undefined,
        ]),
      ]
    )
    assert.deepEqual(mock.calls[7].data, { descr: "edited" })
    assert.ok(
      mock.calls.every(
        (call) =>
          (call.headers as { Authorization: string }).Authorization ===
          "Bearer owner-token"
      )
    )
  })

  it("removes archive material from queue rows and their populated documents", async (t) => {
    const privateFields = {
      archive: { comment: "PRIVATE_SUMMARY" },
      history: [{ comment: "PRIVATE_HISTORY" }],
      lastTransition: { comment: "PRIVATE_LAST" },
    }
    const mock = withMockedApiClient(() => ({
      status: 200,
      data: [
        {
          ...makeTherapyRequest({ _id: requestId }),
          ...privateFields,
          psychologist: {
            _id: ownerId,
            clients: [{ clientEntryId: entryId, ...privateFields }],
          },
        },
      ],
    }))
    t.after(mock.restore)
    const rows = await getAllTherapyRequests(ctx, { status: "archived" })
    assert.equal(rows[0]._id, requestId)
    assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|history|lastTransition/)
  })

  it("sends original assignment and course choices; rejects a bodyless bot accept", async (t) => {
    let response: unknown = true
    const mock = withMockedApiClient(() => ({ status: 201, data: response }))
    t.after(mock.restore)
    const attach = {
      mode: "attach",
      expectedVersion: version,
      clientEntryId: entryId,
    } as const
    const separate = { mode: "separate", expectedVersion: version } as const
    const selection = {
      expectedAssignmentRevision: null,
      expectedCourseVersion: version,
      expectedOwner: ownerId,
      context: "personal",
    } as const
    ctx.session.user = makeUser({ roles: [ROLES.PSYCHOLOGIST] })
    ctx.session.psychologist = makePsychologist({ _id: ownerId })
    await assert.rejects(acceptTherapyRequest(ctx, requestId))
    const form = { name: "Synthetic", operationId }
    assert.equal(
      await acceptTherapyRequest(ctx, requestId, undefined, selection),
      true
    )
    assert.equal(
      await acceptTherapyRequest(ctx, requestId, attach, selection),
      true
    )
    assert.equal(
      await acceptTherapyRequest(ctx, requestId, separate, selection),
      true
    )
    assert.equal(await addNewClient(ctx, form), true)
    assert.equal(await addNewClient(ctx, form), true)
    assert.deepEqual(
      mock.calls.map((c) => c.data),
      [
        selection,
        { ...attach, ...selection },
        { ...separate, ...selection },
        form,
        form,
      ]
    )
    assert.deepEqual(
      mock.calls.map((c) => c.url?.slice(root.length)),
      [
        ...Array(3).fill("/therapy-requests/" + requestId + "/accept"),
        ...Array(2).fill("/psychologists/me/add-new-client"),
      ]
    )
    for (response of [false, ""]) {
      assert.deepEqual(
        await safeCourseExternal(conversation, "write", () =>
          addNewClient(ctx, form)
        ),
        { kind: "unconfirmed" }
      )
    }
    response = { ok: true }
    assert.deepEqual(
      await safeCourseExternal(conversation, "write", () =>
        acceptTherapyRequest(ctx, requestId, undefined, selection)
      ),
      { kind: "unknownOutcome", reason: "unexpectedResponse" }
    )
  })

  it("returns the first receipt through both authorized surfaces with the original token", async (t) => {
    const admin = makeContext({ session: { token: "admin-token" } })
    const restored = { ...receipt, status: "accepted" }
    const mock = withMockedApiClient((config) => {
      if (config.headers.Authorization === "Bearer foreign-token")
        rejectHttp(config, 403, { message: "private" })
      return {
        status: 200,
        data: {
          ...(config.url?.endsWith("/restore") ? restored : receipt),
          comment: "private extra",
        },
      }
    })
    t.after(mock.restore)
    const archive = {
      action: "archive",
      expectedVersion: version,
      comment: "PRIVATE_COMMENT",
    } as const
    const restore = {
      action: "restore",
      expectedVersion: "9".repeat(64),
    } as const
    assert.deepEqual(await transitionCourse(ctx, { entryId }, archive), receipt)
    assert.deepEqual(
      await transitionCourse(admin, { requestId }, archive),
      receipt
    )
    assert.deepEqual(
      await transitionCourse(admin, { requestId }, restore),
      restored
    )
    assert.deepEqual(
      await transitionCourse(ctx, { entryId }, restore),
      restored
    )
    const foreign = makeContext({ session: { token: "foreign-token" } })
    assert.deepEqual(
      await safeCourseExternal(conversation, "write", () =>
        transitionCourse(foreign, { requestId }, archive)
      ),
      { kind: "forbidden" }
    )
    const archiveBody = { expectedVersion: version, comment: "PRIVATE_COMMENT" }
    const restoreBody = { expectedVersion: restore.expectedVersion }
    assert.deepEqual(
      mock.calls
        .slice(0, 4)
        .map((c) => [
          c.method,
          c.url?.slice(root.length),
          c.data,
          (c.headers as { Authorization: string }).Authorization,
        ]),
      [
        [
          "post",
          "/psychologists/me/clients/" + entryId + "/archive",
          archiveBody,
          "Bearer owner-token",
        ],
        [
          "post",
          "/therapy-requests/" + requestId + "/archive",
          archiveBody,
          "Bearer admin-token",
        ],
        [
          "post",
          "/therapy-requests/" + requestId + "/restore",
          restoreBody,
          "Bearer admin-token",
        ],
        [
          "post",
          "/psychologists/me/clients/" + entryId + "/restore",
          restoreBody,
          "Bearer owner-token",
        ],
      ]
    )
  })

  it("keeps private comments off the wire without a token or a valid target, and refuses redirected writes", async (t) => {
    const archive = {
      action: "archive",
      expectedVersion: version,
      comment: "PRIVATE_COMMENT",
    } as const
    const mock = withMockedApiClient((config) => {
      assert.equal(config.maxRedirects, 0)
      rejectHttp(config, 307, { message: "PRIVATE_REDIRECT" })
    })
    t.after(mock.restore)
    assert.deepEqual(
      await safeCourseExternal(conversation, "write", () =>
        transitionCourse(makeContext(), { entryId }, archive)
      ),
      { kind: "unauthorized" }
    )
    assert.deepEqual(
      await safeCourseExternal(conversation, "write", () =>
        transitionCourse(ctx, { requestId: ".." }, archive)
      ),
      { kind: "validation" }
    )
    assert.equal(mock.calls.length, 0)
    assert.deepEqual(
      await safeCourseExternal(conversation, "write", () =>
        transitionCourse(ctx, { entryId }, archive)
      ),
      { kind: "unknownOutcome", reason: "unexpectedResponse", status: 307 }
    )
    assert.equal(mock.calls.length, 1)
  })

  it("keeps missing, read-only and damaged projections distinct from writable detail", async (t) => {
    const base = {
      ...makeTherapyRequest({ _id: requestId }),
      status: "archived",
      accepted: true,
      clientEntryId: entryId,
      therapyRequestId: requestId,
      psychologistId: ownerId,
      expectedVersion: version,
      transitionedAt: instant,
      allowedActions: [],
    }
    let data: unknown = base
    const mock = withMockedApiClient(() => ({ status: 200, data }))
    t.after(mock.restore)
    assert.deepEqual(await getTherapyRequest(ctx, requestId), base)
    data = {
      ...base,
      history: [
        {
          action: "archive",
          at: instant,
          by: userId,
          comment: "PRIVATE_COMMENT",
        },
      ],
    }
    assert.deepEqual(
      await safeCourseExternal(conversation, "read", () =>
        getTherapyRequest(ctx, requestId)
      ),
      { kind: "readFailed", reason: "unexpectedResponse" }
    )
    const restricted = {
      ...makeTherapyRequest({ _id: requestId }),
      status: "pending",
      caseCode: "REVERSE_MISMATCH",
      allowedActions: [],
    }
    data = restricted
    assert.deepEqual(await getTherapyRequest(ctx, requestId), restricted)
    data = { ...restricted, caseCode: "PRIVATE_BODY" }
    assert.deepEqual(
      await safeCourseExternal(conversation, "read", () =>
        getTherapyRequest(ctx, requestId)
      ),
      { kind: "readFailed", reason: "unexpectedResponse" }
    )
    data = {
      ...receipt,
      clientEntryId: null,
      psychologistId: null,
      status: "pending",
    }
    assert.deepEqual(
      await transitionCourse(
        ctx,
        { requestId },
        { action: "restore", expectedVersion: version }
      ),
      data
    )
    data = { ...receipt, therapyRequestId: null, status: "active" }
    assert.deepEqual(
      await transitionCourse(
        ctx,
        { entryId },
        { action: "restore", expectedVersion: version }
      ),
      data
    )
    data = { ...receipt, therapyRequestId: ownerId }
    assert.deepEqual(
      await safeCourseExternal(conversation, "write", () =>
        transitionCourse(
          ctx,
          { requestId },
          { action: "archive", expectedVersion: version }
        )
      ),
      { kind: "unknownOutcome", reason: "unexpectedResponse" }
    )
  })

  it("binds session creates to the exact course and leaves a lost response uncertain", async (t) => {
    const form = {
      psychologist: "me",
      client: userId,
      clientEntryId: entryId,
      therapyRequest: requestId,
      duration: 60,
      price: { value: 100 },
    }
    const saved = {
      ...form,
      _id: operationId,
      psychologist: ownerId,
      dateTime: 1,
    }
    let timeout = false
    const mock = withMockedApiClient((config) => {
      if (timeout) throw new AxiosError("private", "ECONNABORTED", config)
      return { status: 201, data: saved }
    })
    t.after(mock.restore)
    assert.deepEqual(await addTherapySession(ctx, form), saved)
    assert.deepEqual(
      await addTherapySession(ctx, { ...form, psychologist: ownerId }, ownerId),
      saved
    )
    timeout = true
    assert.deepEqual(
      await safeCourseExternal(conversation, "write", () =>
        addTherapySession(ctx, form)
      ),
      { kind: "unknownOutcome", reason: "timeout" }
    )
    assert.deepEqual(
      mock.calls.map((c) => [c.url?.slice(root.length), c.data]),
      [
        ["/therapy-sessions/me", form],
        ["/therapy-sessions", { ...form, psychologist: ownerId }],
        ["/therapy-sessions/me", form],
      ]
    )
    assert.deepEqual(
      await safeCourseExternal(conversation, "read", () =>
        getTherapySession(ctx, operationId)
      ),
      { kind: "readFailed", reason: "timeout" }
    )
    assert.equal(mock.calls[3].method, "get")
    assert.equal(mock.calls[3].url, root + "/therapy-sessions/" + operationId)
  })

  it("projects only verified continuation information from an authorized blocking request", async (t) => {
    const base = {
      ...makeTherapyRequest({ _id: requestId }),
      status: "accepted",
      accepted: true,
      psychologistId: ownerId,
      clientEntryId: entryId,
      therapyRequestId: requestId,
      expectedVersion: version,
      transitionedAt: instant,
      allowedActions: ["restore"],
      history: [
        {
          action: "archive",
          at: instant,
          by: userId,
          comment: "PRIVATE_COMMENT",
        },
      ],
    }
    const original = "8".repeat(64)
    let data: unknown = {
      ...base,
      resumeTransition: { action: "restore", expectedVersion: original },
    }
    const mock = withMockedApiClient(() => ({ status: 200, data }))
    t.after(mock.restore)
    assert.deepEqual(await readOpeningBusy(ctx), { kind: "refresh" })
    assert.equal(mock.calls.length, 0)
    assert.deepEqual(
      await readOpeningBusy(ctx, { requestId, action: "restore" }),
      {
        kind: "interruptedTransition",
        requestId,
        transition: { action: "restore", expectedVersion: original },
      }
    )
    assert.deepEqual(
      await readOpeningBusy(ctx, { requestId, action: "archive" }),
      { kind: "refresh" }
    )
    data = base
    assert.deepEqual(await readOpeningBusy(ctx, { requestId }), {
      kind: "accepted",
      requestId,
    })
    assert.deepEqual(
      await readOpeningBusy(ctx, { requestId, action: "restore" }),
      { kind: "refresh" }
    )
    data = {
      ...makeTherapyRequest({ _id: requestId }),
      status: "pending",
      acceptancePending: true,
      caseCode: "ACCEPTANCE_PENDING",
      allowedActions: ["continueAcceptance"],
    }
    assert.deepEqual(await readOpeningBusy(ctx, { requestId }), {
      kind: "acceptancePending",
      requestId,
    })
    data = { ...base, accepted: false, status: "pending" }
    assert.deepEqual(await readOpeningBusy(ctx, { requestId }), {
      kind: "refresh",
    })
    for (const bad of [
      { ...base, _id: entryId },
      {
        ...base,
        resumeTransition: { action: "restore", expectedVersion: "bad" },
      },
    ]) {
      data = bad
      assert.deepEqual(
        await safeCourseExternal(conversation, "read", () =>
          readOpeningBusy(ctx, { requestId, action: "restore" })
        ),
        { kind: "readFailed", reason: "unexpectedResponse" }
      )
    }
    assert.ok(
      mock.calls.every(
        (c) =>
          c.method === "get" &&
          c.url === root + "/therapy-requests/" + requestId
      )
    )
  })
})
