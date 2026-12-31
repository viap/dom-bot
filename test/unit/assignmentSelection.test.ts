import { manageTherapyRequest } from "@/api/controllerTherapyRequests/manageTherapyRequest"
import assert from "node:assert/strict"
import { it } from "node:test"
import {
  assignmentSelection,
  exactDate,
  requireAssignmentSelection,
} from "@/api/controllerTherapyRequests/assignmentSelection"
import {
  courseDetail,
  courseRows,
  linkedRestoreReceipt,
} from "@/api/common/courseResponse"
import { acceptTherapyRequest } from "@/api/controllerTherapyRequests/acceptTherapyRequest"
import { mutateLinkedTherapyRequest } from "@/api/controllerTherapyRequests/linkedTherapyRequest"
import { ROLES } from "@/common/enums/roles"
import { makeContext } from "../helpers/fakeConversation"
import {
  makeUser,
  makePsychologist,
  makeTherapyRequest,
} from "../helpers/fixtures"
import { withMockedApiClient } from "../helpers/apiClientMock"
import { ownerId, requestId, version, instant } from "../helpers/courseApi"

const original = {
  expectedAssignmentRevision: 7,
  expectedCourseVersion: version,
  expectedOwner: ownerId,
  context: "personal",
} as const
const context = (roles = [ROLES.PSYCHOLOGIST]) =>
  makeContext({
    session: {
      token: "synthetic",
      user: makeUser({ roles }),
      psychologist: makePsychologist({ _id: ownerId }),
    },
  })
it("never invents null for a missing revision and validates exact UTC timestamps", () => {
  const row = {
    ...makeTherapyRequest({ psychologist: makePsychologist({ _id: ownerId }) }),
    expectedVersion: version,
  }
  assert.equal(
    assignmentSelection(row, "personal")?.expectedAssignmentRevision,
    null
  )
  Reflect.deleteProperty(row, "assignmentRevision")
  assert.equal(assignmentSelection(row, "personal"), undefined)
  for (const value of [
    undefined,
    "2026-02-30T00:00:00.000Z",
    "tomorrow",
    "2026-12-30",
    "2026-12-30T10:00:00+04:00",
  ])
    assert.equal(exactDate(value), false)
  assert.equal(exactDate(instant), true)
})
it("combined staff roles cannot act as a different psychologist, and general context allows only transfer", () => {
  for (const roles of [
    [ROLES.ADMIN],
    [ROLES.EDITOR],
    [ROLES.ADMIN, ROLES.PSYCHOLOGIST],
  ]) {
    const ctx = context(roles)
    for (const action of ["accept", "waiting", "reject", "transfer"] as const) {
      assert.throws(() =>
        requireAssignmentSelection(
          ctx,
          { ...original, expectedOwner: "e".repeat(24) },
          action
        )
      )
      if (!roles.includes(ROLES.PSYCHOLOGIST))
        assert.throws(() => requireAssignmentSelection(ctx, original, action))
    }
    for (const action of ["accept", "waiting", "reject"] as const)
      assert.throws(() =>
        requireAssignmentSelection(
          ctx,
          { ...original, context: "general" },
          action
        )
      )
    assert.equal(
      requireAssignmentSelection(
        ctx,
        { ...original, context: "general" },
        "transfer"
      ).expectedOwner,
      ownerId
    )
  }
})
it("forwards assignment and separate course versions exactly in ordinary and linked acceptance", async (t) => {
  const previous = process.env.API_URL
  process.env.API_URL = "http://reminders.test"
  t.after(() => {
    if (previous === undefined) delete process.env.API_URL
    else process.env.API_URL = previous
  })
  const mock = withMockedApiClient((c) => ({
    status: c.url?.includes("/linked/") ? 200 : 201,
    data: true,
  }))
  t.after(mock.restore)
  const choice = { mode: "separate", expectedVersion: "9".repeat(64) } as const
  await acceptTherapyRequest(context(), requestId, choice, original)
  await mutateLinkedTherapyRequest(
    context(),
    requestId,
    { owner: ownerId, revision: 3 },
    { action: "accept", choice },
    original
  )
  assert.deepEqual(
    mock.calls.map((c) => c.data),
    [
      { ...choice, ...original },
      { owner: ownerId, revision: 3, action: "accept", choice, ...original },
    ]
  )
  for (const action of ["waiting", "decline", "redirect"] as const) {
    await mutateLinkedTherapyRequest(
      context(),
      requestId,
      { owner: ownerId, revision: 3 },
      action === "redirect" ? { action, target: "f".repeat(24) } : { action },
      original
    )
    assert.equal(
      (mock.calls.at(-1)?.data as typeof original).expectedAssignmentRevision,
      7
    )
  }
  assert.equal(mock.calls.length, 5)
})
it("accepts only valid system history reasons and manual actors", () => {
  const detail = () => ({
    ...makeTherapyRequest({ _id: requestId }),
    status: "archived",
    psychologistId: null,
    therapyRequestId: requestId,
    clientEntryId: null,
    transitionedAt: instant,
    allowedActions: ["restore"],
    expectedVersion: version,
  })
  for (const reason of ["assignment_timeout", "initial_cleanup"] as const) {
    const good = {
      ...detail(),
      history: [
        {
          action: "archive",
          at: instant,
          by: "system:therapy-request-archive",
          reason,
          inputVersion: version,
        },
      ],
    }
    assert.doesNotThrow(() => courseDetail(good as never, { requestId }))
    for (const change of [
      { reason: "other" },
      { by: "bad-id" },
      { inputVersion: "bad" },
      { action: "restore" },
    ])
      assert.throws(() =>
        courseDetail(
          {
            ...detail(),
            history: [{ ...good.history[0], ...change }],
          } as never,
          { requestId }
        )
      )
  }
})
it("restore acknowledgements bind operation, input, owner, status and both revisions", () => {
  const command = {
    action: "restore",
    expectedVersion: version,
    operationId: "123e4567-e89b-42d3-a456-426614174000",
    targetOwner: ownerId,
  } as const
  const receipt = {
    therapyRequestId: requestId,
    clientEntryId: null,
    psychologistId: ownerId,
    transitionedAt: instant,
    status: "pending",
    operationId: command.operationId,
    inputVersion: version,
    assignmentRevision: 8,
    handoffRevision: 5,
    expectedVersion: "9".repeat(64),
  }
  assert.doesNotThrow(() =>
    linkedRestoreReceipt(receipt as never, { requestId }, command)
  )
  for (const change of [
    { operationId: "different" },
    { inputVersion: "0".repeat(64) },
    { psychologistId: null },
    { status: "archived" },
    { assignmentRevision: -1 },
    { handoffRevision: 0 },
    { expectedVersion: "bad" },
  ])
    assert.throws(() =>
      linkedRestoreReceipt(
        { ...receipt, ...change } as never,
        { requestId },
        command
      )
    )
})

it("validates management separately from personal handoff and preserves null owners and cleared text", async (t) => {
  const previous = process.env.API_URL
  process.env.API_URL = "http://management.test"
  t.after(() => {
    if (previous === undefined) delete process.env.API_URL
    else process.env.API_URL = previous
  })
  const row = {
    ...makeTherapyRequest({ _id: requestId, psychologist: null, descr: "" }),
    status: "pending" as const,
    accepted: false,
    psychologistId: null,
    therapyRequestId: requestId,
    clientEntryId: null,
    transitionedAt: null,
    expectedVersion: version,
    assignmentRevision: null,
    allowedActions: [],
    management: {
      handoffRevision: 3,
      actions: ["edit", "delete"] as ("edit" | "delete")[],
    },
    assignmentSelection: {
      ...original,
      context: "general" as const,
      expectedOwner: null,
      expectedAssignmentRevision: null,
    },
  }
  assert.equal(courseDetail(structuredClone(row), { requestId }).descr, "")
  assert.equal(courseRows([structuredClone(row)])[0].psychologist, null)
  for (const invalid of [
    { management: { handoffRevision: -1, actions: ["edit"] } },
    { management: { handoffRevision: 3, actions: ["accept"] } },
    { management: { handoffRevision: 3, actions: ["edit", "edit"] } },
    { handoffSelection: { owner: ownerId, revision: 3 } },
    { assignmentRevision: undefined },
    { expectedVersion: undefined },
    { psychologist: undefined },
    { acceptancePending: true },
  ]) {
    assert.throws(() => courseRows([{ ...row, ...invalid }]))
    assert.throws(() =>
      courseDetail({ ...row, ...invalid } as never, { requestId })
    )
  }
  assert.throws(() =>
    courseDetail({ ...row, psychologistId: ownerId }, { requestId })
  )
  const mock = withMockedApiClient(() => ({ status: 200, data: true }))
  t.after(mock.restore)
  await manageTherapyRequest(context([ROLES.EDITOR]), row, {
    action: "edit",
    descr: "",
  })
  assert.deepEqual(mock.calls[0].data, {
    action: "edit",
    context: "general",
    expectedOwner: null,
    expectedAssignmentRevision: null,
    expectedCourseVersion: version,
    handoffRevision: 3,
    descr: "",
  })
  assert.ok(
    mock.calls[0].url?.endsWith(`/therapy-requests/${requestId}/manage`)
  )
  await assert.rejects(
    manageTherapyRequest(context([ROLES.EDITOR]), row, { action: "delete" })
  )
  await assert.rejects(
    manageTherapyRequest(context(), row, { action: "edit", name: "Other" })
  )
  await assert.rejects(
    manageTherapyRequest(
      context([ROLES.ADMIN]),
      { ...row, assignmentSelection: original },
      { action: "edit", name: "Other" }
    )
  )
  assert.equal(mock.calls.length, 1)
})
