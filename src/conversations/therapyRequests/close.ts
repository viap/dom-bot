import type { Conversation } from "@grammyjs/conversations"
import { safeCourseExternal } from "@/api/common/courseOutcome"
import {
  canManageRequest,
  manageTherapyRequest,
} from "@/api/controllerTherapyRequests/manageTherapyRequest"
import type { TherapyRequestDto } from "@/common/dto/therapyRequest.dto"
import type { MyContext } from "@/common/types/myContext"
import { createForm } from "@/components/Form/form"
import { FORM_INPUT_TYPES } from "@/components/Form/enums/formInputTypes"
import { FORM_RESULT_STATUSES } from "@/components/Form/enums/formResultStatuses"
import {
  courseMenuResult,
  coursePrompt,
  reportCourseWriteFailure,
  type CourseSubmitGuard,
} from "@/conversations/coursePrompt"
import { CONVERSATION_NAMES } from "@/conversations/enums/conversationNames"
import type { BotConversation } from "@/conversations/types/botConversation"

export async function confirmRequestManagement(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  request: TherapyRequestDto,
  action: "close" | "delete",
  guard?: CourseSubmitGuard
) {
  if (
    !request.management ||
    !canManageRequest(ctx, action) ||
    !guard ||
    !(await guard(ctx))
  )
    return { ctx, stepsBack: 2 }
  let comment: string | undefined
  if (action === "close") {
    const form = createForm(conversation, ctx, [
      {
        name: "comment",
        alias: "комментарий",
        type: FORM_INPUT_TYPES.STRING,
        optional: true,
        onTextMessage: async (current) => {
          await current.deleteMessage().catch(() => undefined)
        },
      },
    ] as const)
    const result = await form.requestData()
    ctx = form.currentContext
    if (result.status !== FORM_RESULT_STATUSES.FINISHED) return { ctx }
    comment = result.data.comment?.trim() || undefined
  }
  const answer = await coursePrompt(
    conversation,
    ctx,
    (action === "close" ? "Закрыть до принятия?" : "Удалить заявку?") +
      "\nЗаявка: " +
      request.name.slice(0, 160) +
      "\nНомер заявки: " +
      request._id +
      "\nИсходное обращение с сайта и его история сохранятся." +
      (comment ? "\nКомментарий добавлен." : ""),
    [{ label: "Подтвердить", action: "confirmManagement" }],
    { authorize: (current) => canManageRequest(current, action) }
  )
  ctx = answer.ctx
  if (answer.action !== "confirmManagement")
    return courseMenuResult(ctx, answer.action)
  if (!(await guard(ctx))) return { ctx, stepsBack: 2 }
  const outcome = await safeCourseExternal(conversation, "write", () =>
    manageTherapyRequest(
      ctx,
      request,
      action === "close"
        ? { action, ...(comment ? { comment } : {}) }
        : { action }
    )
  )
  if (outcome.kind === "success") {
    await ctx.reply(action === "close" ? "Заявка закрыта." : "Заявка удалена.")
    return { ctx, stepsBack: 2 }
  }
  await reportCourseWriteFailure(ctx, outcome, "Не удалось изменить заявку.")
  return { ctx, stepsBack: 2 }
}

const therapyRequestClose: BotConversation = {
  getName: () => CONVERSATION_NAMES.THERAPY_REQUEST_CLOSE,
  getConversation:
    (request: TherapyRequestDto, guard?: CourseSubmitGuard) =>
    (conversation, ctx) =>
      confirmRequestManagement(conversation, ctx, request, "close", guard),
}
export default therapyRequestClose
