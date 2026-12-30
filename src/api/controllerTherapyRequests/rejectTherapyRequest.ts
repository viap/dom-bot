import { confirmedBoolean, courseCreated } from "@/api/common/courseResponse"
import { requireAssignmentSelection } from "@/api/controllerTherapyRequests/assignmentSelection"
import type { AssignmentSelection } from "@/common/dto/therapyRequest.dto"
import { MyContext } from "@/common/types/myContext"
import { postRequest } from "../common/postRequest"
import { API_PATHS } from "../consts/apiPaths"

export async function rejectTherapyRequest(
  ctx: MyContext,
  therapyRequestId: string,
  selection?: AssignmentSelection
): Promise<boolean> {
  return confirmedBoolean(
    await postRequest(
      ctx,
      API_PATHS.therapyRequests.reject(therapyRequestId),
      requireAssignmentSelection(ctx, selection, "reject"),
      courseCreated
    )
  )
}
