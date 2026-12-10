import { courseOk, requireCourseId } from "@/api/common/courseResponse"
import { getRequest } from "@/api/common/getRequest"
import { API_PATHS } from "@/api/consts/apiPaths"
import { currentUserAlias } from "@/common/consts/currentUserAlias"
import { TherapySessionDto } from "@/common/dto/therapySession.dto"
import { MyContext } from "@/common/types/myContext"

type HistorySession = Omit<TherapySessionDto, "dateTime"> & {
  dateTime: number | null
}

const historyView = { ...courseOk, params: { view: "history" } }

export async function getTherapySessions(
  ctx: MyContext,
  psychologistId: string = currentUserAlias,
  userId?: string,
  period?: { from: number; to: number }
): Promise<Array<TherapySessionDto>> {
  return getRequest<Array<TherapySessionDto>>(
    ctx,
    userId
      ? API_PATHS.therapySessions.forPsychologistWithClient(
          psychologistId,
          userId
        )
      : period
      ? API_PATHS.therapySessions.forPsychologistForPeriod(
          psychologistId,
          period.from,
          period.to
        )
      : API_PATHS.therapySessions.forPsychologist(psychologistId)
  )
}

export async function getTherapySession(
  ctx: MyContext,
  sessionId: string
): Promise<HistorySession | null> {
  const result = await getRequest<HistorySession | "" | null>(
    ctx,
    API_PATHS.therapySessions.one(requireCourseId(sessionId)),
    historyView
  )
  return result || null
}

export async function getClientSessionHistory(
  ctx: MyContext,
  clientId: string
) {
  const rows = await getRequest<Pick<HistorySession, "_id" | "dateTime">[]>(
    ctx,
    API_PATHS.therapySessions.forPsychologistWithClient(
      currentUserAlias,
      requireCourseId(clientId)
    ),
    historyView
  )
  return rows.map(({ _id, dateTime }) => ({
    _id: requireCourseId(_id),
    dateTime: Number.isFinite(dateTime) ? dateTime : null,
  }))
}
