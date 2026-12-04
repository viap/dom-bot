import { courseCreated, isCourseId } from "@/api/common/courseResponse"
import { postRequest } from "@/api/common/postRequest"
import { API_PATHS } from "@/api/consts/apiPaths"
import { AddTherapySessionDto } from "@/api/dto/addTherapySession.dto"
import { currentUserAlias } from "@/common/consts/currentUserAlias"
import { SavedTherapySessionDto } from "@/common/dto/therapySession.dto"
import { MyContext } from "@/common/types/myContext"

export async function addTherapySession(
  ctx: MyContext,
  therapySession: AddTherapySessionDto,
  psychologistId: string = currentUserAlias
): Promise<SavedTherapySessionDto> {
  const saved = await postRequest<SavedTherapySessionDto>(
    ctx,
    psychologistId === currentUserAlias
      ? API_PATHS.therapySessions.createForPsychologist(currentUserAlias)
      : API_PATHS.therapySessions.create,
    psychologistId === currentUserAlias
      ? therapySession
      : { ...therapySession, psychologist: psychologistId },
    courseCreated
  )
  if (
    !saved ||
    ![saved._id, saved.client, saved.psychologist, saved.clientEntryId].every(
      isCourseId
    ) ||
    (saved.therapyRequest != null && !isCourseId(saved.therapyRequest)) ||
    !Number.isFinite(saved.dateTime) ||
    !Number.isFinite(saved.duration) ||
    !Number.isFinite(saved.price?.value)
  ) {
    throw new Error("Unexpected session creation response")
  }
  return saved
}
