import { courseOk, courseRows } from "@/api/common/courseResponse"
import { currentUserAlias } from "@/common/consts/currentUserAlias"
import type { ArchiveFilter, ClientRow } from "@/common/dto/course.dto"
import { MyContext } from "@/common/types/myContext"
import { getRequest } from "../common/getRequest"
import { API_PATHS } from "../consts/apiPaths"

export async function getPsychologistClients(
  ctx: MyContext,
  psychologistId: typeof currentUserAlias = currentUserAlias,
  params?: ArchiveFilter
): Promise<ClientRow[]> {
  return getRequest<ClientRow[]>(
    ctx,
    API_PATHS.psychologists.clients(psychologistId),
    { ...courseOk, params }
  ).then(courseRows)
}
