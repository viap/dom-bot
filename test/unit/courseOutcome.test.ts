import { ROLES } from "@/common/enums/roles"
import { makeUser, makePsychologist } from "../helpers/fixtures"
import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it } from "node:test"
import { AxiosError } from "axios"
import { safeCourseExternal } from "@/api/common/courseOutcome"
import { acceptTherapyRequest } from "@/api/controllerTherapyRequests/acceptTherapyRequest"
import { addNewClient } from "@/api/controllerPsychologists/addNewClient"
import { makeContext, makeFakeConversation } from "../helpers/fakeConversation"
import { withMockedApiClient } from "../helpers/apiClientMock"
import {
  requestId,
  entryId,
  ownerId,
  userId,
  version,
  operationId,
  rejectHttp,
} from "../helpers/courseApi"

describe("replay-safe course failures", () => {
  const ctx = makeContext({
    session: {
      token: "PRIVATE_JWT",
      user: makeUser({ roles: [ROLES.PSYCHOLOGIST] }),
      psychologist: makePsychologist({ _id: ownerId }),
    },
  })
  const conversation = makeFakeConversation() as never
  let apiUrl: string | undefined
  beforeEach(() => {
    apiUrl = process.env.API_URL
    process.env.API_URL = "http://course-api.test"
  })
  afterEach(() => {
    if (apiUrl === undefined) delete process.env.API_URL
    else process.env.API_URL = apiUrl
  })

  async function submit(status: number, data: unknown) {
    const mock = withMockedApiClient((config) =>
      rejectHttp(config, status, data)
    )
    try {
      const outcome = await safeCourseExternal(conversation, "write", () =>
        acceptTherapyRequest(ctx, requestId, undefined, {
          expectedAssignmentRevision: null,
          expectedCourseVersion: version,
          expectedOwner: ownerId,
          context: "personal",
        })
      )
      assert.equal(mock.calls.length, 1)
      assert.doesNotMatch(
        JSON.stringify(outcome),
        /PRIVATE|Authorization|Bearer/
      )
      return outcome
    } finally {
      mock.restore()
    }
  }

  it("keeps only validated fields of the challenge and fails closed on a malformed challenge", async () => {
    const challenge = {
      statusCode: 409,
      code: "CHOICE_REQUIRED",
      targetId: requestId,
      clientEntryIds: [userId, entryId],
      modes: ["attach", "separate"],
      expectedVersion: version,
    }
    assert.deepEqual(
      await submit(409, { ...challenge, comment: "PRIVATE_COMMENT" }),
      {
        kind: "conflict",
        code: "CHOICE_REQUIRED",
        targetId: requestId,
        clientEntryIds: [userId, entryId],
        modes: ["attach", "separate"],
        expectedVersion: version,
      }
    )
    for (const invalid of [
      { expectedVersion: "PRIVATE" },
      { clientEntryIds: [entryId, "short"] },
      { modes: ["attach"] },
      { targetId: null },
      { targetId: ownerId },
    ]) {
      assert.deepEqual(await submit(409, { ...challenge, ...invalid }), {
        kind: "unknownOutcome",
        reason: "unexpectedResponse",
        status: 409,
      })
    }
  })

  it("preserves documented pending and blocking-request hints without treating targetId as the blocker", async () => {
    const busy = { statusCode: 409, code: "OPENING_BUSY", targetId: ownerId }
    const pending = { kind: "pending", code: "OPENING_BUSY", targetId: ownerId }
    for (const action of ["archive", "restore"]) {
      assert.deepEqual(
        await submit(409, {
          ...busy,
          resumeRequestId: requestId,
          resumeAction: action,
        }),
        { ...pending, read: { requestId, action } }
      )
    }
    assert.deepEqual(
      await submit(409, { ...busy, resumeRequestId: requestId }),
      { ...pending, read: { requestId } }
    )
    for (const unusable of [
      {},
      { resumeAction: "restore" },
      { resumeRequestId: "short" },
      { resumeRequestId: requestId, resumeAction: "PRIVATE" },
      { resumeRequestId: requestId, resumeAction: null },
    ]) {
      assert.deepEqual(await submit(409, { ...busy, ...unusable }), pending)
    }
    assert.deepEqual(
      await submit(409, { ...busy, code: "ACCEPTANCE_PENDING" }),
      { ...pending, code: "ACCEPTANCE_PENDING" }
    )
  })

  it("preserves stale, protected, identity and integrity codes without server prose", async () => {
    for (const code of [
      "VERSION_STALE",
      "CHOICE_STALE",
      "CHOICE_CONFLICT",
      "MANUAL_COMMAND_REPLAY",
      "OWNER_MISSING",
      "IDENTITY_UNCONFIRMED",
      "ENTRY_AMBIGUOUS",
      "COURSE_ARCHIVED",
      "COURSE_PROTECTED",
      "COURSE_MISMATCH",
      "SESSION_RELINK",
      "ENTRY_ID_INVALID",
      "ENTRY_ID_NOT_UNIQUE",
      "REQUEST_MISSING",
      "REQUEST_LINK_INVALID",
      "REVERSE_MISMATCH",
      "PENDING_HAS_LINK",
      "MULTIPLE_REQUEST_LINKS",
      "ACCEPTED_WITHOUT_ENTRY",
      "OWNER_MISMATCH",
      "OWNER_USER_MISSING",
      "CLIENT_USER_MISSING",
      "USER_MISSING",
      "CLIENT_MISMATCH",
      "CLIENTS_INVALID",
      "REQUEST_STATE_INVALID",
      "ACCEPTANCE_INVALID",
      "COURSE_REVISION_INVALID",
    ]) {
      assert.deepEqual(
        await submit(409, {
          statusCode: 409,
          code,
          targetId: requestId,
          message: "PRIVATE_BODY",
        }),
        { kind: "conflict", code, targetId: requestId }
      )
    }
    for (const fields of [
      { activeClientEntryId: entryId },
      { activeRequestId: requestId },
      {},
    ]) {
      assert.deepEqual(
        await submit(409, {
          statusCode: 409,
          code: "ACTIVE_COURSE",
          ...fields,
        }),
        { kind: "conflict", code: "ACTIVE_COURSE", ...fields }
      )
    }
  })

  it("keeps access, validation, throttling and uncertain writes distinct", async () => {
    for (const [status, kind] of [
      [400, "validation"],
      [401, "unauthorized"],
      [403, "forbidden"],
      [404, "notFound"],
      [429, "rateLimited"],
    ] as const) {
      assert.deepEqual(
        await submit(status, {
          message: "PRIVATE_COMMENT",
          errors: { comment: "PRIVATE_BODY" },
        }),
        { kind }
      )
    }
    for (const status of [409, 502, 503]) {
      assert.deepEqual(
        await submit(status, { statusCode: status, code: "PRIVATE_UNKNOWN" }),
        { kind: "unknownOutcome", reason: "unexpectedResponse", status }
      )
    }
    const mock = withMockedApiClient((config) => {
      throw new AxiosError("PRIVATE_MESSAGE", "ERR_NETWORK", config)
    })
    try {
      assert.deepEqual(
        await safeCourseExternal(conversation, "write", () =>
          addNewClient(ctx, { name: "Synthetic", operationId })
        ),
        { kind: "unknownOutcome", reason: "transport" }
      )
      assert.equal(mock.calls.length, 1)
      assert.deepEqual(mock.calls[0].data, { name: "Synthetic", operationId })
    } finally {
      mock.restore()
    }
  })
})
