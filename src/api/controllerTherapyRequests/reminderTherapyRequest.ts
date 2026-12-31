import {
  courseDetail,
  courseOk,
  isCourseId,
  InvalidCourseInput,
} from "@/api/common/courseResponse"
import { getRequest } from "@/api/common/getRequest"
import type { RequestDetail } from "@/common/dto/course.dto"
import type { ReminderLink } from "@/common/dto/therapyRequest.dto"
import type { MyContext } from "@/common/types/myContext"

export function isReminderLink(
  link: ReminderLink | undefined
): link is ReminderLink {
  return (
    !!link &&
    (link.route === "p" || link.route === "m") &&
    isCourseId(link.requestId) &&
    Number.isSafeInteger(link.assignmentRevision) &&
    link.assignmentRevision > 0
  )
}

export async function getReminderTherapyRequest(
  ctx: MyContext,
  link: ReminderLink
) {
  if (ctx.chat?.type !== "private" || !isReminderLink(link))
    throw new InvalidCourseInput()
  const { requestId, ...params } = link
  const detail = courseDetail(
    await getRequest<RequestDetail>(
      ctx,
      `/therapy-requests/reminders/${requestId}`,
      { ...courseOk, params }
    ),
    { requestId }
  )
  if (
    detail.assignmentRevision !== link.assignmentRevision ||
    detail.status !== "pending" ||
    detail.accepted ||
    detail.acceptancePending ||
    detail.caseCode !== undefined
  )
    throw new Error("Unexpected reminder card")
  return detail
}
