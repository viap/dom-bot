import { courseCreated, confirmedBoolean } from "@/api/common/courseResponse"
import type { AcceptChoice } from "@/common/dto/course.dto"
import { MyContext } from "@/common/types/myContext"
import { postRequest } from "../common/postRequest"
import { API_PATHS } from "../consts/apiPaths"

export async function acceptTherapyRequest(
  ctx: MyContext,
  therapyRequestId: string,
  choice?: AcceptChoice
): Promise<boolean> {
  return confirmedBoolean(
    await postRequest(
      ctx,
      API_PATHS.therapyRequests.accept(therapyRequestId),
      choice,
      courseCreated
    )
  )
}
