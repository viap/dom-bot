import { safeCourseExternal } from "@/api/common/courseOutcome"
import { rejectTherapyRequest } from "@/api/controllerTherapyRequests/rejectTherapyRequest"
import { mutateLinkedTherapyRequest } from "@/api/controllerTherapyRequests/linkedTherapyRequest"
import type { TherapyRequestDto } from "@/common/dto/therapyRequest.dto"
import {
  reportCourseWriteFailure,
  courseMenuResult,
  coursePrompt,
  type CourseSubmitGuard,
} from "@/conversations/coursePrompt"
import { CONVERSATION_NAMES } from "../enums/conversationNames"
import type { BotConversation } from "../types/botConversation"

const therapyRequestReject: BotConversation = {
  getName: () => CONVERSATION_NAMES.THERAPY_REQUEST_REJECT,
  getConversation:
    (therapyRequest: TherapyRequestDto, guard?: CourseSubmitGuard) =>
    async (conversation, ctx) => {
      if (guard && !(await guard(ctx))) return { ctx, stepsBack: 2 }
      if (therapyRequest.handoffSelection) {
        const answer = await coursePrompt(
          conversation,
          ctx,
          therapyRequest.handoffSelection
            ? "Вернуть администратору для выбора другого психолога?"
            : "Вернуть заявку администратору?",
          [{ label: "Вернуть администратору", action: "confirm" }]
        )
        if (answer.action !== "confirm")
          return courseMenuResult(answer.ctx, answer.action)
        ctx = answer.ctx
        if (guard && !(await guard(ctx))) return { ctx, stepsBack: 2 }
      }
      const outcome = await safeCourseExternal(conversation, "write", () =>
        therapyRequest.handoffSelection
          ? mutateLinkedTherapyRequest(
              ctx,
              therapyRequest._id,
              therapyRequest.handoffSelection,
              { action: "decline" },
              therapyRequest.assignmentSelection
            )
          : rejectTherapyRequest(
              ctx,
              therapyRequest._id,
              therapyRequest.assignmentSelection
            )
      )
      if (outcome.kind === "success") {
        await ctx.reply(
          outcome.value
            ? "Заявка возвращена администратору."
            : "Карточка изменилась. Откройте список заново."
        )
        return { ctx, stepsBack: 2 }
      }
      await reportCourseWriteFailure(
        ctx,
        outcome,
        "Не удалось вернуть заявку администратору."
      )
    },
}

export default therapyRequestReject
