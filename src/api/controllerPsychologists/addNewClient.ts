import { courseCreated, confirmedBoolean } from "@/api/common/courseResponse"
import { currentUserAlias } from "@/common/consts/currentUserAlias"
import { MyContext } from "@/common/types/myContext"
import { postRequest } from "../common/postRequest"
import { API_PATHS } from "../consts/apiPaths"
import { AddNewClientDto } from "../dto/addNewClient.dto"

export async function addNewClient(
  ctx: MyContext,
  user: AddNewClientDto,
  psychologistId: typeof currentUserAlias = currentUserAlias
): Promise<boolean> {
  return confirmedBoolean(
    await postRequest(
      ctx,
      API_PATHS.psychologists.addClient(psychologistId),
      user,
      courseCreated
    )
  )
}
