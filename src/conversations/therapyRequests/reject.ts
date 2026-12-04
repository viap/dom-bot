import { safeCourseExternal } from "@/api/common/courseOutcome"
import { rejectTherapyRequest } from "@/api/controllerTherapyRequests/rejectTherapyRequest"
import type { TherapyRequestDto } from "@/common/dto/therapyRequest.dto"
import {
  reportCourseWriteFailure,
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
      const outcome = await safeCourseExternal(conversation, "write", () =>
        rejectTherapyRequest(ctx, therapyRequest._id)
      )
      if (outcome.kind === "success") {
        await ctx.reply("Заявка отклонена.")
        return { stepsBack: 2 }
      }
      await reportCourseWriteFailure(
        ctx,
        outcome,
        "Не удалось отклонить заявку."
      )
    },
}

export default therapyRequestReject
