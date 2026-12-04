import type { RequestDetail } from "@/common/dto/course.dto"
import { courseOk, courseDetail } from "@/api/common/courseResponse"
import { MyContext } from "@/common/types/myContext"
import { getRequest } from "../common/getRequest"
import { API_PATHS } from "../consts/apiPaths"

export async function getTherapyRequest(
  ctx: MyContext,
  therapyRequestId: string
): Promise<RequestDetail> {
  const detail = await getRequest<RequestDetail>(
    ctx,
    API_PATHS.therapyRequests.one(therapyRequestId),
    courseOk
  )
  return courseDetail(detail, { requestId: therapyRequestId })
}
