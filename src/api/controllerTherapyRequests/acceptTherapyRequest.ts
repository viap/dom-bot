import {
  requireAssignmentSelection,
  requireAcceptanceContinuation,
} from "@/api/controllerTherapyRequests/assignmentSelection"
import type {
  AssignmentSelection,
  AcceptanceContinuation,
} from "@/common/dto/therapyRequest.dto"
import { courseCreated, confirmedBoolean } from "@/api/common/courseResponse"
import type { AcceptChoice } from "@/common/dto/course.dto"
import { MyContext } from "@/common/types/myContext"
import { postRequest } from "../common/postRequest"
import { API_PATHS } from "../consts/apiPaths"

export async function acceptTherapyRequest(
  ctx: MyContext,
  therapyRequestId: string,
  choice?: AcceptChoice,
  selection?: AssignmentSelection,
  continuation?: AcceptanceContinuation
): Promise<boolean> {
  if (continuation) {
    requireAcceptanceContinuation(ctx, continuation)
  } else requireAssignmentSelection(ctx, selection, "accept")
  return confirmedBoolean(
    await postRequest(
      ctx,
      API_PATHS.therapyRequests.accept(therapyRequestId),
      { ...choice, ...(continuation ? { continuation } : selection) },
      courseCreated
    )
  )
}
