import { safeCourseExternal } from "@/api/common/courseOutcome"
import { confirmedBoolean, courseOk } from "@/api/common/courseResponse"
import { postRequest } from "@/api/common/postRequest"
import { requireAssignmentSelection } from "@/api/controllerTherapyRequests/assignmentSelection"
import { mutateLinkedTherapyRequest } from "@/api/controllerTherapyRequests/linkedTherapyRequest"
import type { TherapyRequestDto } from "@/common/dto/therapyRequest.dto"
import {
  reportCourseWriteFailure,
  type CourseSubmitGuard,
} from "@/conversations/coursePrompt"
import { CONVERSATION_NAMES } from "@/conversations/enums/conversationNames"
import type { BotConversation } from "@/conversations/types/botConversation"

const therapyRequestWaiting: BotConversation = {
  getName: () => CONVERSATION_NAMES.THERAPY_REQUEST_WAITING,
  getConversation:
    (row: TherapyRequestDto, guard?: CourseSubmitGuard) =>
    async (conversation, ctx) => {
      if (!guard || !(await guard(ctx))) return { ctx, stepsBack: 2 }
      const outcome = await safeCourseExternal(conversation, "write", () =>
        row.handoffSelection
          ? mutateLinkedTherapyRequest(
              ctx,
              row._id,
              row.handoffSelection,
              { action: "waiting" },
              row.assignmentSelection
            )
          : postRequest(
              ctx,
              `/therapy-requests/${row._id}/waiting-for-client`,
              requireAssignmentSelection(
                ctx,
                row.assignmentSelection,
                "waiting"
              ),
              courseOk
            ).then(confirmedBoolean)
      )
      if (outcome.kind === "success" && outcome.value)
        await ctx.reply(
          "Отмечено: ожидаю ответа клиента. Сроки заявки не изменились."
        )
      else if (outcome.kind !== "success")
        await reportCourseWriteFailure(
          ctx,
          outcome,
          "Не удалось отметить ожидание. Откройте карточку заново."
        )
      else
        await ctx.reply("Действие не подтверждено. Откройте карточку заново.")
      return { ctx, stepsBack: 1 }
    },
}
export default therapyRequestWaiting
