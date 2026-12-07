import { courseOk, courseRows } from "@/api/common/courseResponse"
import { currentUserAlias } from "@/common/consts/currentUserAlias"
import type { RequestQueueFilter, RequestRow } from "@/common/dto/course.dto"
import { MyContext } from "@/common/types/myContext"
import { getRequest } from "../common/getRequest"
import { API_PATHS } from "../consts/apiPaths"

export async function getPsychologistTherapyRequests(
  ctx: MyContext,
  params?: RequestQueueFilter,
  psychologistId: string = currentUserAlias
): Promise<RequestRow[]> {
  return getRequest<RequestRow[]>(
    ctx,
    API_PATHS.therapyRequests.forPsychologist(psychologistId),
    { ...courseOk, params }
  ).then(courseRows)
}
