import { deleteRequest } from "@/api/common/deleteRequest"
import { getRequest } from "@/api/common/getRequest"
import { putRequest } from "@/api/common/putRequest"
import {
  courseOk,
  confirmedBoolean,
  courseDetail,
} from "@/api/common/courseResponse"
import { API_PATHS } from "@/api/consts/apiPaths"
import type { EditClientDto } from "@/api/dto/editClient.dto"
import type { ClientDetail } from "@/common/dto/course.dto"
import type { MyContext } from "@/common/types/myContext"

export async function getClientDetail(
  ctx: MyContext,
  entryId: string
): Promise<ClientDetail> {
  const card = await getRequest<ClientDetail>(
    ctx,
    API_PATHS.psychologists.myClient(entryId),
    courseOk
  )
  return courseDetail(card, { entryId })
}

export async function editClientEntry(
  ctx: MyContext,
  entryId: string,
  data: EditClientDto
): Promise<boolean> {
  return confirmedBoolean(
    await putRequest(
      ctx,
      API_PATHS.psychologists.myClient(entryId),
      data,
      courseOk
    )
  )
}

export async function deleteClientEntry(
  ctx: MyContext,
  entryId: string
): Promise<boolean> {
  return confirmedBoolean(
    await deleteRequest(
      ctx,
      API_PATHS.psychologists.myClient(entryId),
      courseOk
    )
  )
}
