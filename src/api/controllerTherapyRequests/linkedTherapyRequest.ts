import {
  requireAssignmentSelection,
  requireAcceptanceContinuation,
} from "@/api/controllerTherapyRequests/assignmentSelection"
import type {
  AssignmentSelection,
  AcceptanceContinuation,
  HandoffSelection,
} from "@/common/dto/therapyRequest.dto"
import {
  courseOk,
  courseDetail,
  confirmedBoolean,
  isCourseId,
  InvalidCourseInput,
} from "@/api/common/courseResponse"
import { getRequest } from "@/api/common/getRequest"
import { postRequest } from "@/api/common/postRequest"
import { API_PATHS } from "@/api/consts/apiPaths"
import type { AcceptChoice, RequestDetail } from "@/common/dto/course.dto"
import type { MyContext } from "@/common/types/myContext"

export function isHandoffSelection(
  selection: HandoffSelection | undefined
): selection is HandoffSelection {
  return (
    !!selection &&
    isCourseId(selection.owner) &&
    Number.isSafeInteger(selection.revision) &&
    selection.revision > 0
  )
}

export async function getLinkedTherapyRequest(
  ctx: MyContext,
  id: string,
  selection: HandoffSelection
) {
  if (!isHandoffSelection(selection)) throw new InvalidCourseInput()
  const detail = await getRequest<RequestDetail>(
    ctx,
    API_PATHS.therapyRequests.linked(id),
    { ...courseOk, params: selection }
  )
  if (
    detail?.handoffSelection?.owner !== selection.owner ||
    detail.handoffSelection.revision !== selection.revision
  )
    throw new Error("Unexpected handoff selection")
  return courseDetail(detail, { requestId: id })
}

export async function mutateLinkedTherapyRequest(
  ctx: MyContext,
  id: string,
  selection: HandoffSelection,
  intent:
    | { action: "accept"; choice?: AcceptChoice }
    | { action: "decline" | "waiting" }
    | { action: "redirect"; target: string },
  assignment?: AssignmentSelection,
  continuation?: AcceptanceContinuation
) {
  if (!isHandoffSelection(selection)) throw new InvalidCourseInput()
  if (continuation) {
    requireAcceptanceContinuation(ctx, continuation)
    if (
      intent.action !== "accept" ||
      continuation.owner.toLowerCase() !== selection.owner.toLowerCase()
    )
      throw new InvalidCourseInput()
  } else {
    requireAssignmentSelection(
      ctx,
      assignment,
      intent.action === "decline"
        ? "reject"
        : intent.action === "redirect"
        ? "transfer"
        : intent.action
    )
    if (assignment?.expectedOwner !== selection.owner)
      throw new InvalidCourseInput()
  }
  return confirmedBoolean(
    await postRequest(
      ctx,
      API_PATHS.therapyRequests.linked(id),
      {
        ...selection,
        ...intent,
        ...(continuation ? { continuation } : assignment),
      },
      courseOk
    )
  )
}
