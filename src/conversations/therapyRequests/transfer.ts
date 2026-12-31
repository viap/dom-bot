import { requireAssignmentSelection } from "@/api/controllerTherapyRequests/assignmentSelection"
import { manageTherapyRequest } from "@/api/controllerTherapyRequests/manageTherapyRequest"
import { safeCourseExternal } from "@/api/common/courseOutcome"
import {
  reportCourseWriteFailure,
  type CourseSubmitGuard,
} from "@/conversations/coursePrompt"
import { safeExternal } from "@/common/utils/safeExternal"
import { getAllPsychologists } from "@/api/controllerPsychologists/getAllPsychologists"
import { updateTherapyRequest } from "@/api/controllerTherapyRequests/updateTherapyRequest"
import { mutateLinkedTherapyRequest } from "@/api/controllerTherapyRequests/linkedTherapyRequest"
import { TherapyRequestDto } from "@/common/dto/therapyRequest.dto"
import { MyContext } from "@/common/types/myContext"
import { FORM_INPUT_TYPES } from "@/components/Form/enums/formInputTypes"
import { FORM_RESULT_STATUSES } from "@/components/Form/enums/formResultStatuses"
import { createForm } from "@/components/Form/form"
import { Conversation } from "@grammyjs/conversations"
import { CONVERSATION_NAMES } from "../enums/conversationNames"
import { BotConversation } from "../types/botConversation"
import { ConversationResult } from "../types/conversationResult"

const therapyRequestTransfer: BotConversation = {
  getName() {
    return CONVERSATION_NAMES.THERAPY_REQUEST_TRANSFER
  },

  getConversation(therapyRequest: TherapyRequestDto, guard: CourseSubmitGuard) {
    return async (
      conversation: Conversation<MyContext>,
      ctx: MyContext
    ): Promise<ConversationResult | undefined> => {
      if (therapyRequest.management && (!guard || !(await guard(ctx))))
        return { ctx, stepsBack: 2 }
      const psychologists = await safeExternal(conversation, () =>
        getAllPsychologists(ctx)
      )

      const inputs = [
        {
          name: "psychologist",
          alias: "психолог",
          type: FORM_INPUT_TYPES.SELECT,
          values: psychologists
            .filter((psychologist) => {
              if (therapyRequest.handoffSelection)
                return (
                  psychologist._id !== therapyRequest.handoffSelection.owner
                )
              return therapyRequest.psychologist
                ? psychologist._id !== therapyRequest.psychologist._id
                : true
            })
            .map((psychologist) => {
              return { text: psychologist.user.name, value: psychologist._id }
            }),
        },
      ] as const

      const form = createForm(conversation, ctx, inputs)
      const formResult = await form.requestData()

      const current = form.currentContext
      if (formResult.status !== FORM_RESULT_STATUSES.FINISHED)
        return { ctx: current }
      if (!(await guard(current))) return { ctx: current, stepsBack: 2 }
      const target = formResult.data.psychologist
      if (typeof target !== "string") return { ctx: current }
      const outcome = await safeCourseExternal(
        conversation,
        "write",
        async () =>
          therapyRequest.management
            ? manageTherapyRequest(current, therapyRequest, {
                action: "transfer",
                psychologist: target,
              })
            : therapyRequest.handoffSelection
            ? mutateLinkedTherapyRequest(
                current,
                therapyRequest._id,
                therapyRequest.handoffSelection,
                { action: "redirect", target },
                therapyRequest.assignmentSelection
              )
            : Boolean(
                await updateTherapyRequest(current, therapyRequest._id, {
                  psychologist: target,
                  ...requireAssignmentSelection(
                    current,
                    therapyRequest.assignmentSelection,
                    "transfer"
                  ),
                })
              )
      )
      if (outcome.kind === "success") {
        await current.reply("Заявка перенаправлена.")
        return { ctx: current, stepsBack: 2 }
      }
      await reportCourseWriteFailure(
        current,
        outcome,
        "Не удалось перенаправить заявку."
      )
      return { ctx: current }
    }
  },
}

export default therapyRequestTransfer
