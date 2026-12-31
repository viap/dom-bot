import { safeCourseExternal } from "@/api/common/courseOutcome"
import { deleteTherapyRequest } from "@/api/controllerTherapyRequests/deleteTherapyRequest"
import { canManageRequest } from "@/api/controllerTherapyRequests/manageTherapyRequest"
import { confirmRequestManagement } from "@/conversations/therapyRequests/close"
import type { TherapyRequestDto } from "@/common/dto/therapyRequest.dto"
import {
  reportCourseWriteFailure,
  type CourseSubmitGuard,
} from "@/conversations/coursePrompt"
import { CONVERSATION_NAMES } from "../enums/conversationNames"
import type { BotConversation } from "../types/botConversation"

const therapyRequestDelete: BotConversation = {
  getName: () => CONVERSATION_NAMES.THERAPY_REQUEST_DELETE,
  getConversation:
    (therapyRequest: TherapyRequestDto, guard?: CourseSubmitGuard) =>
    async (conversation, ctx) => {
      if (!canManageRequest(ctx, "delete")) return { ctx, stepsBack: 2 }
      if (therapyRequest.management)
        return confirmRequestManagement(
          conversation,
          ctx,
          therapyRequest,
          "delete",
          guard
        )
      if (guard && !(await guard(ctx))) return { ctx, stepsBack: 2 }
      const outcome = await safeCourseExternal(conversation, "write", () =>
        deleteTherapyRequest(ctx, therapyRequest._id)
      )
      if (outcome.kind === "success") {
        await ctx.reply("Заявка удалена.")
        return { stepsBack: 2 }
      }
      await reportCourseWriteFailure(ctx, outcome, "Не удалось удалить заявку.")
    },
}

export default therapyRequestDelete
