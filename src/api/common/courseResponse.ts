import {
  exactDate,
  isAssignmentRevision,
  isAcceptanceContinuation,
} from "@/api/controllerTherapyRequests/assignmentSelection"
import type {
  ClientDetail,
  RequestDetail,
  CourseTarget,
  TransitionAction,
  TransitionReceipt,
  LinkedRestoreReceipt,
  TransitionCommand,
} from "@/common/dto/course.dto"
import type { RequestManagement } from "@/common/dto/therapyRequest.dto"

export function isRequestManagement(
  value: unknown
): value is RequestManagement {
  if (!value || typeof value !== "object") return false
  const management = value as RequestManagement
  return (
    Number.isSafeInteger(management.handoffRevision) &&
    management.handoffRevision > 0 &&
    Array.isArray(management.actions) &&
    management.actions.every((action) =>
      ["transfer", "edit", "close", "delete"].includes(action)
    ) &&
    new Set(management.actions).size === management.actions.length
  )
}

function validManagedRequest(row: Record<string, unknown>): boolean {
  if (row.management === undefined) return true
  const owner = row.psychologist as { _id?: unknown } | null | undefined
  return (
    isRequestManagement(row.management) &&
    row.handoffSelection === undefined &&
    row.caseCode === undefined &&
    row.status === "pending" &&
    row.accepted === false &&
    !row.acceptancePending &&
    row.resumeTransition === undefined &&
    isCourseVersion(row.expectedVersion) &&
    isAssignmentRevision(row.assignmentRevision) &&
    (owner === null || (!!owner && isCourseId(owner._id)))
  )
}

export function isCourseId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{24}$/i.test(value)
}

export function isCourseVersion(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value)
}

export function isTransitionAction(value: unknown): value is TransitionAction {
  return value === "archive" || value === "restore"
}

export class InvalidCourseInput extends Error {
  constructor() {
    super("Invalid course command")
  }
}

export class MissingCourseActor extends Error {
  constructor() {
    super("Authenticated course actor required")
  }
}

export function requireCourseId(value: string): string {
  if (!isCourseId(value)) throw new InvalidCourseInput()
  return value
}

export const conflictCodes = [
  "ASSIGNMENT_STALE",
  "ASSIGNMENT_INVALID",
  "ASSIGNMENT_SELECTION_REQUIRED",
  "ACCEPTANCE_CONTINUATION_STALE",
  "handoff_changed",
  "handoff_busy",
  "handoff_selection_required",
  "CHOICE_STALE",
  "VERSION_STALE",
  "CHOICE_CONFLICT",
  "COURSE_ARCHIVED",
  "COURSE_PROTECTED",
  "ENTRY_AMBIGUOUS",
  "COURSE_MISMATCH",
  "SESSION_RELINK",
  "MANUAL_COMMAND_REPLAY",
  "IDENTITY_UNCONFIRMED",
  "OWNER_MISSING",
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
] as const

function invalidResponse(): never {
  throw new Error("Unexpected course API response")
}

export const courseOk = {
  maxRedirects: 0,
  validateStatus: (status: number) => status === 200,
}
export const courseCreated = {
  maxRedirects: 0,
  validateStatus: (status: number) => status === 201,
}

// The JSON belongs to this HTTP response. Only selected top-level detail
// may carry archive history. Strip private fields from queue rows and their populated documents.
const privateCourseFields = new Set([
  "archive",
  "history",
  "comment",
  "lastTransition",
  "acceptance",
  "createdBy",
  "reminders",
  "reminderHistory",
])
function omitPrivateCourseFields(value: unknown): void {
  if (!value || typeof value !== "object") return
  for (const [key, child] of Object.entries(value)) {
    if (privateCourseFields.has(key)) Reflect.deleteProperty(value, key)
    else omitPrivateCourseFields(child)
  }
}

export function courseRows<T>(value: T[]): T[] {
  if (!Array.isArray(value)) return invalidResponse()
  if (
    value.some(
      (row) =>
        row &&
        typeof row === "object" &&
        !validManagedRequest(row as Record<string, unknown>)
    )
  )
    return invalidResponse()
  omitPrivateCourseFields(value)
  return value
}

export function confirmedBoolean(value: unknown): boolean {
  if (value === true || value === false) return value
  // The legacy manual endpoint returns an empty body for a missing profile.
  if (value === "" || value == null) return false
  return invalidResponse()
}

function sameId(left: unknown, right: string): boolean {
  return isCourseId(left) && left.toLowerCase() === right.toLowerCase()
}

export function courseDetail<T extends ClientDetail | RequestDetail>(
  detail: T,
  target: CourseTarget
): T {
  const personal = "entryId" in target
  if (
    !detail ||
    !Array.isArray(detail.allowedActions) ||
    !(personal
      ? sameId(detail.clientEntryId, target.entryId)
      : "_id" in detail && sameId(detail._id, target.requestId))
  )
    return invalidResponse()
  if (
    personal &&
    "personSessionCount" in detail &&
    detail.personSessionCount !== undefined &&
    (!Number.isSafeInteger(detail.personSessionCount) ||
      detail.personSessionCount < 0)
  )
    return invalidResponse()
  for (const [field, child] of Object.entries(detail)) {
    if (field === "history" || field === "archive") continue
    if (privateCourseFields.has(field)) Reflect.deleteProperty(detail, field)
    else omitPrivateCourseFields(child)
  }
  if ("_id" in detail) {
    if (
      !validManagedRequest(detail) ||
      (detail.management !== undefined &&
        (!("psychologistId" in detail) ||
          (detail.psychologist === null
            ? detail.psychologistId !== null
            : !sameId(detail.psychologistId, detail.psychologist!._id)) ||
          typeof detail.name !== "string" ||
          (detail.descr !== undefined && typeof detail.descr !== "string"))) ||
      (detail.assignmentRevision !== undefined &&
        !isAssignmentRevision(detail.assignmentRevision)) ||
      [detail.assignedAt, detail.waitingForClientAt].some(
        (value) => value !== undefined && value !== null && !exactDate(value)
      ) ||
      (detail.canMarkWaiting !== undefined &&
        typeof detail.canMarkWaiting !== "boolean") ||
      (detail.acceptanceContinuation !== undefined &&
        !isAcceptanceContinuation(detail.acceptanceContinuation))
    )
      return invalidResponse()
  }
  if (detail.caseCode !== undefined) {
    if (
      !(
        detail.caseCode === "ACCEPTANCE_PENDING" ||
        conflictCodes.some((code) => code === detail.caseCode)
      ) ||
      detail.allowedActions.some((a) => a !== "continueAcceptance") ||
      "history" in detail ||
      "archive" in detail ||
      "resumeTransition" in detail ||
      "expectedVersion" in detail
    )
      return invalidResponse()
    return detail
  }
  if (
    ![
      detail.psychologistId,
      detail.clientEntryId,
      detail.therapyRequestId,
    ].every((id) => id === null || isCourseId(id)) ||
    !(
      personal ? ["active", "archived"] : ["pending", "accepted", "archived"]
    ).includes(detail.status) ||
    (personal &&
      (!("sessions" in detail) ||
        !Array.isArray(detail.sessions) ||
        !Number.isFinite(detail.personHours))) ||
    (!detail.allowedActions.length &&
      (detail.history !== undefined || detail.archive !== undefined)) ||
    !isCourseVersion(detail.expectedVersion) ||
    !detail.allowedActions.every(isTransitionAction) ||
    (!personal && !sameId(detail.therapyRequestId, target.requestId))
  )
    return invalidResponse()
  if (
    detail.history?.some(
      (event) =>
        !isTransitionAction(event.action) ||
        !exactDate(event.at) ||
        (event.inputVersion !== undefined &&
          !isCourseVersion(event.inputVersion)) ||
        (event.by === "system:therapy-request-archive"
          ? (personal && detail.therapyRequestId === null) ||
            event.action !== "archive" ||
            !isSystemArchiveReason(event.reason)
          : !isCourseId(event.by) || event.reason !== undefined)
    )
  )
    return invalidResponse()
  if (
    detail.archive &&
    (!exactDate(detail.archive.archivedAt) ||
      (detail.archive.archivedBy === "system:therapy-request-archive"
        ? (personal && detail.therapyRequestId === null) ||
          !isSystemArchiveReason(detail.archive.reason)
        : !isCourseId(detail.archive.archivedBy) ||
          detail.archive.reason !== undefined))
  )
    return invalidResponse()
  if (
    "_id" in detail &&
    detail.linkedRestore &&
    (detail.status !== "archived" ||
      !detail.allowedActions.includes("restore") ||
      !isCourseVersion(detail.linkedRestore.expectedVersion) ||
      detail.linkedRestore.expectedVersion !== detail.expectedVersion ||
      (detail.linkedRestore.targetOwner !== null &&
        !isCourseId(detail.linkedRestore.targetOwner)))
  )
    return invalidResponse()
  // An interrupted operation needs its own original token and the API's current permission.
  const hint = detail.resumeTransition
  if (
    hint !== undefined &&
    (!hint ||
      !isTransitionAction(hint.action) ||
      !isCourseVersion(hint.expectedVersion) ||
      !detail.allowedActions.includes(hint.action))
  )
    return invalidResponse()
  return detail
}

export function transitionReceipt(
  receipt: TransitionReceipt,
  target: CourseTarget,
  action: TransitionAction
): TransitionReceipt {
  if (
    !receipt ||
    ![
      receipt.psychologistId,
      receipt.clientEntryId,
      receipt.therapyRequestId,
    ].every((id) => id === null || isCourseId(id)) ||
    !("entryId" in target
      ? sameId(receipt.clientEntryId, target.entryId)
      : sameId(receipt.therapyRequestId, target.requestId)) ||
    !(action === "archive"
      ? receipt.status === "archived"
      : ["pending", "accepted", "active"].includes(receipt.status)) ||
    typeof receipt.transitionedAt !== "string" ||
    !Number.isFinite(Date.parse(receipt.transitionedAt))
  )
    return invalidResponse()
  const {
    psychologistId,
    clientEntryId,
    therapyRequestId,
    status,
    transitionedAt,
  } = receipt
  return {
    psychologistId,
    clientEntryId,
    therapyRequestId,
    status,
    transitionedAt,
  }
}

export function isSystemArchiveReason(
  value: unknown
): value is "assignment_timeout" | "initial_cleanup" {
  return value === "assignment_timeout" || value === "initial_cleanup"
}
export const systemArchiveReasonText = {
  assignment_timeout: "Автоматически архивирована через 30 дней без решения",
  initial_cleanup: "Автоматически архивирована при разборе старых заявок",
}

export function linkedRestoreReceipt(
  value: TransitionReceipt,
  target: CourseTarget,
  command: Extract<TransitionCommand, { action: "restore" }>
): LinkedRestoreReceipt {
  transitionReceipt(value, target, "restore")
  const receipt = value as LinkedRestoreReceipt
  if (
    !("requestId" in target) ||
    receipt.operationId !== command.operationId ||
    receipt.inputVersion !== command.expectedVersion ||
    receipt.psychologistId !== command.targetOwner ||
    receipt.status !== "pending" ||
    receipt.clientEntryId !== null ||
    !Number.isSafeInteger(receipt.assignmentRevision) ||
    receipt.assignmentRevision < (command.targetOwner ? 1 : 0) ||
    !Number.isSafeInteger(receipt.handoffRevision) ||
    receipt.handoffRevision < 1 ||
    !isCourseVersion(receipt.expectedVersion)
  )
    return invalidResponse()
  return {
    ...transitionReceipt(value, target, "restore"),
    operationId: receipt.operationId,
    inputVersion: receipt.inputVersion,
    assignmentRevision: receipt.assignmentRevision,
    handoffRevision: receipt.handoffRevision,
    expectedVersion: receipt.expectedVersion,
  }
}
