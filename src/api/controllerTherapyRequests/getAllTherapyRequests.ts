import { getAttentionRequests } from "@/api/controllerTherapyRequests/getAttentionRequests"
import { courseOk, courseRows } from "@/api/common/courseResponse"
import type { RequestQueueFilter, RequestRow } from "@/common/dto/course.dto"
import { MyContext } from "@/common/types/myContext"
import { getRequest } from "../common/getRequest"
import { API_PATHS } from "../consts/apiPaths"

export async function getAllTherapyRequests(
  ctx: MyContext,
  params?: RequestQueueFilter
): Promise<RequestRow[]> {
  if (params?.attention) return getAttentionRequests(ctx)
  return getRequest<RequestRow[]>(ctx, API_PATHS.therapyRequests.all, {
    ...courseOk,
    params,
  }).then(courseRows)
}
