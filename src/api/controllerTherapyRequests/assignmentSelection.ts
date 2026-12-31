import {
  isCourseId,
  isCourseVersion,
  InvalidCourseInput,
} from "@/api/common/courseResponse"
import type {
  AssignmentSelection,
  AcceptanceContinuation,
  TherapyRequestDto,
} from "@/common/dto/therapyRequest.dto"
import type { MyContext } from "@/common/types/myContext"
import { ROLES } from "@/common/enums/roles"

export const isAssignmentRevision = (value: unknown): value is number | null =>
  value === null ||
  (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)

export function isAssignmentSelection(
  value: AssignmentSelection | undefined
): value is AssignmentSelection {
  return (
    !!value &&
    isAssignmentRevision(value.expectedAssignmentRevision) &&
    isCourseVersion(value.expectedCourseVersion) &&
    (value.expectedOwner === null || isCourseId(value.expectedOwner)) &&
    (value.context === "personal" || value.context === "general")
  )
}

export function isAcceptanceContinuation(
  value: AcceptanceContinuation | undefined
): value is AcceptanceContinuation {
  return (
    !!value &&
    typeof value.operationId === "string" &&
    (isCourseId(value.operationId) ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        value.operationId
      )) &&
    isAssignmentRevision(value.assignmentRevision) &&
    isCourseId(value.owner) &&
    isCourseVersion(value.inputVersion)
  )
}

export function assignmentSelection(
  row: TherapyRequestDto & { expectedVersion?: string },
  context: AssignmentSelection["context"]
): AssignmentSelection | undefined {
  const selection = {
    expectedAssignmentRevision: row.assignmentRevision,
    expectedCourseVersion: row.expectedVersion,
    expectedOwner: row.handoffSelection?.owner ?? row.psychologist?._id ?? null,
    context,
  } as AssignmentSelection
  return isAssignmentSelection(selection) ? selection : undefined
}

export function requireAssignmentSelection(
  ctx: MyContext,
  selection: AssignmentSelection | undefined,
  action: "accept" | "waiting" | "reject" | "transfer"
) {
  if (
    !isAssignmentSelection(selection) ||
    ctx.chat?.type !== "private" ||
    !ctx.session.token
  )
    throw new InvalidCourseInput()
  const roles = ctx.session.user?.roles ?? []
  if (
    selection.context === "personal"
      ? !roles.includes(ROLES.PSYCHOLOGIST) ||
        !selection.expectedOwner ||
        ctx.session.psychologist?._id.toLowerCase() !==
          selection.expectedOwner.toLowerCase()
      : action !== "transfer" ||
        !roles.some((role) => role === ROLES.ADMIN || role === ROLES.EDITOR)
  )
    throw new InvalidCourseInput()
  return selection
}

export function exactDate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() ===
      value.replace(/Z$/, value.includes(".") ? "Z" : ".000Z")
  )
}

export function requireAcceptanceContinuation(
  ctx: MyContext,
  value: AcceptanceContinuation
) {
  if (
    !isAcceptanceContinuation(value) ||
    ctx.chat?.type !== "private" ||
    !ctx.session.token ||
    !ctx.session.user?.roles.includes(ROLES.PSYCHOLOGIST) ||
    value.owner.toLowerCase() !== ctx.session.psychologist?._id.toLowerCase()
  )
    throw new InvalidCourseInput()
  return value
}
