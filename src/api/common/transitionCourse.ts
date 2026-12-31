import { postRequest } from "@/api/common/postRequest"
import {
  courseOk,
  InvalidCourseInput,
  MissingCourseActor,
  isCourseVersion,
  isTransitionAction,
  transitionReceipt,
  linkedRestoreReceipt,
} from "@/api/common/courseResponse"
import { API_PATHS } from "@/api/consts/apiPaths"
import type {
  CourseTarget,
  TransitionCommand,
  TransitionReceipt,
} from "@/common/dto/course.dto"
import type { MyContext } from "@/common/types/myContext"

export async function transitionCourse(
  ctx: MyContext,
  target: CourseTarget,
  command: TransitionCommand
): Promise<TransitionReceipt> {
  if (!ctx.session.token) throw new MissingCourseActor()
  if (
    !isTransitionAction(command.action) ||
    !isCourseVersion(command.expectedVersion)
  )
    throw new InvalidCourseInput()
  const path =
    "entryId" in target
      ? API_PATHS.psychologists.myClient(target.entryId)
      : API_PATHS.therapyRequests.one(target.requestId)
  const body = {
    expectedVersion: command.expectedVersion,
    ...(command.action === "restore" &&
      command.operationId && {
        operationId: command.operationId,
        targetOwner: command.targetOwner,
      }),
    ...(command.action === "archive" &&
      command.comment !== undefined && { comment: command.comment }),
  }
  const receipt = await postRequest<TransitionReceipt>(
    ctx,
    path + "/" + command.action,
    body,
    courseOk
  )
  const confirmed = transitionReceipt(receipt, target, command.action)
  return command.action === "restore" && command.operationId
    ? linkedRestoreReceipt(receipt, target, command)
    : confirmed
}
