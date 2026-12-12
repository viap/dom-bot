import { logPath } from "@/api/common/apiLogPolicy"
import { isAxiosError } from "axios"
import type { Conversation } from "@grammyjs/conversations"
import type { MyContext } from "@/common/types/myContext"
import type { TransitionAction } from "@/common/dto/course.dto"
import { safeExternal } from "@/common/utils/safeExternal"

import {
  conflictCodes,
  InvalidCourseInput,
  MissingCourseActor,
  isCourseId,
  isCourseVersion,
  isTransitionAction,
} from "@/api/common/courseResponse"

export type OpeningReadHint = { requestId: string; action?: TransitionAction }
type Conflict =
  | { code: (typeof conflictCodes)[number]; targetId?: string }
  | {
      code: "ACTIVE_COURSE"
      targetId?: string
      activeRequestId?: string
      activeClientEntryId?: string
    }
  | {
      code: "CHOICE_REQUIRED"
      targetId: string
      clientEntryIds: string[]
      modes: ["attach", "separate"]
      expectedVersion: string
    }

type Pending =
  | {
      kind: "pending"
      code: "OPENING_BUSY"
      targetId?: string
      read?: OpeningReadHint
    }
  | { kind: "pending"; code: "ACCEPTANCE_PENDING"; targetId?: string }

export type CourseFailure =
  | Pending
  | {
      kind: "unknownOutcome" | "readFailed"
      reason: "timeout" | "transport" | "unexpectedResponse"
      status?: number
    }
  | {
      kind:
        | "validation"
        | "unauthorized"
        | "forbidden"
        | "notFound"
        | "rateLimited"
        | "unconfirmed"
    }
  | ({ kind: "conflict" } & Conflict)

export type CourseOutcome<T> =
  | { kind: "success"; value: T; source: "live" | "recorded" }
  | CourseFailure

function conflict(
  data: Record<string, unknown>,
  path: string
): Extract<CourseFailure, { kind: "conflict" | "pending" }> | undefined {
  const target = isCourseId(data.targetId) ? { targetId: data.targetId } : {}
  switch (data.code) {
    case "CHOICE_REQUIRED":
      if (
        !isCourseId(data.targetId) ||
        ![
          `/therapy-requests/${data.targetId.toLowerCase()}/accept`,
          `/therapy-requests/linked/${data.targetId.toLowerCase()}`,
        ].includes(path.toLowerCase()) ||
        !isCourseVersion(data.expectedVersion) ||
        !Array.isArray(data.clientEntryIds) ||
        !data.clientEntryIds.length ||
        !data.clientEntryIds.every(isCourseId) ||
        !Array.isArray(data.modes) ||
        data.modes.length !== 2 ||
        !data.modes.includes("attach") ||
        !data.modes.includes("separate")
      )
        return
      return {
        kind: "conflict",
        code: data.code,
        targetId: data.targetId,
        expectedVersion: data.expectedVersion,
        clientEntryIds: data.clientEntryIds,
        modes: ["attach", "separate"],
      }
    case "ACCEPTANCE_PENDING":
      return { kind: "pending", code: data.code, ...target }
    case "OPENING_BUSY": {
      // targetId can be a profile. Only the explicit hint can address a GET.
      const read =
        isCourseId(data.resumeRequestId) &&
        (data.resumeAction === undefined ||
          isTransitionAction(data.resumeAction))
          ? {
              requestId: data.resumeRequestId,
              ...(data.resumeAction && { action: data.resumeAction }),
            }
          : undefined
      return {
        kind: "pending",
        code: data.code,
        ...target,
        ...(read && { read }),
      }
    }
    case "ACTIVE_COURSE":
      return {
        kind: "conflict",
        code: data.code,
        ...target,
        ...(isCourseId(data.activeRequestId) && {
          activeRequestId: data.activeRequestId,
        }),
        ...(isCourseId(data.activeClientEntryId) && {
          activeClientEntryId: data.activeClientEntryId,
        }),
      }
    default: {
      const code = conflictCodes.find((item) => item === data.code)
      if (code) return { kind: "conflict", code, ...target }
    }
  }
}

function courseFailure(
  error: unknown,
  operation: "read" | "write"
): CourseFailure {
  if (error instanceof MissingCourseActor) return { kind: "unauthorized" }
  if (error instanceof InvalidCourseInput) return { kind: "validation" }
  const kind = operation === "write" ? "unknownOutcome" : "readFailed"
  if (isAxiosError(error)) {
    switch (error.response?.status) {
      case 400:
        return { kind: "validation" }
      case 401:
        return { kind: "unauthorized" }
      case 403:
        return { kind: "forbidden" }
      case 404:
        return { kind: "notFound" }
      case 429:
        return { kind: "rateLimited" }
      case 409: {
        const data = error.response.data
        if (data && typeof data === "object" && data.statusCode === 409) {
          const known = conflict(data, logPath(error.config?.url))
          if (known) return known
        }
      }
    }
    if (error.response)
      return {
        kind,
        reason: "unexpectedResponse",
        status: error.response.status,
      }
    const timeout = error.code === "ECONNABORTED" || error.code === "ETIMEDOUT"
    return { kind, reason: timeout ? "timeout" : "transport" }
  }
  return { kind, reason: "unexpectedResponse" }
}

// Map errors inside the recorded task. Replay loads the same branch and receipt.
// Project private reads inside task before returning the data needed for replay.
export async function safeCourseExternal<T>(
  conversation: Conversation<MyContext>,
  operation: "read" | "write",
  task: () => Promise<T>
): Promise<CourseOutcome<T>> {
  let executed = false
  const outcome = await safeExternal<
    CourseFailure | { kind: "success"; value: T }
  >(conversation, async () => {
    executed = true
    try {
      const value = await task()
      if (
        operation === "write" &&
        (value === false || value === "" || value == null)
      ) {
        return { kind: "unconfirmed" }
      }
      return { kind: "success", value }
    } catch (error) {
      return courseFailure(error, operation)
    }
  })
  if (outcome.kind !== "success") return outcome
  return { ...outcome, source: executed ? "live" : "recorded" }
}
