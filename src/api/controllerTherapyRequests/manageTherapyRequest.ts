import {
  courseOk,
  InvalidCourseInput,
  isCourseId,
  isRequestManagement,
  requireCourseId,
} from "@/api/common/courseResponse"
import { postRequest } from "@/api/common/postRequest"
import { isAssignmentSelection } from "@/api/controllerTherapyRequests/assignmentSelection"
import type {
  TherapyRequestDto,
  RequestManagementAction,
} from "@/common/dto/therapyRequest.dto"
import { ROLES } from "@/common/enums/roles"
import type { MyContext } from "@/common/types/myContext"

export function canManageRequest(
  ctx: MyContext,
  action: RequestManagementAction
) {
  const roles = ctx.session.user?.roles ?? []
  return (
    ctx.chat?.type === "private" &&
    !!ctx.session.token &&
    !!ctx.session.user?._id &&
    (roles.includes(ROLES.ADMIN) ||
      (action !== "delete" && roles.includes(ROLES.EDITOR)))
  )
}

type ManagementIntent =
  | { action: "transfer"; psychologist: string }
  | { action: "edit"; name?: string; descr?: string }
  | { action: "close"; comment?: string }
  | { action: "delete" }

export async function manageTherapyRequest(
  ctx: MyContext,
  request: TherapyRequestDto,
  intent: ManagementIntent
) {
  const selection = request.assignmentSelection
  if (
    !canManageRequest(ctx, intent.action) ||
    !isAssignmentSelection(selection) ||
    selection.context !== "general" ||
    request.handoffSelection !== undefined ||
    !isRequestManagement(request.management) ||
    !request.management.actions.includes(intent.action)
  )
    throw new InvalidCourseInput()
  const fields: {
    psychologist?: string
    name?: string
    descr?: string
    comment?: string
  } = {}
  switch (intent.action) {
    case "transfer":
      if (
        !isCourseId(intent.psychologist) ||
        intent.psychologist.toLowerCase() ===
          selection.expectedOwner?.toLowerCase()
      )
        throw new InvalidCourseInput()
      fields.psychologist = intent.psychologist
      break
    case "edit":
      if (intent.name !== undefined) fields.name = intent.name
      if (intent.descr !== undefined) fields.descr = intent.descr
      if (
        !Object.keys(fields).length ||
        Object.values(fields).some((value) => typeof value !== "string")
      )
        throw new InvalidCourseInput()
      break
    case "close":
      if (intent.comment !== undefined) {
        if (typeof intent.comment !== "string") throw new InvalidCourseInput()
        fields.comment = intent.comment
      }
      break
    case "delete":
      break
    default:
      throw new InvalidCourseInput()
  }
  const result = await postRequest(
    ctx,
    `/therapy-requests/${requireCourseId(request._id)}/manage`,
    {
      action: intent.action,
      context: "general",
      expectedAssignmentRevision: selection.expectedAssignmentRevision,
      expectedCourseVersion: selection.expectedCourseVersion,
      expectedOwner: selection.expectedOwner,
      handoffRevision: request.management.handoffRevision,
      ...fields,
    },
    courseOk
  )
  if (result !== true) throw new Error("Unexpected management response")
  return true
}
