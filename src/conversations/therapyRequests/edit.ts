import { safeCourseExternal } from "@/api/common/courseOutcome"
import {
  reportCourseWriteFailure,
  type CourseSubmitGuard,
} from "@/conversations/coursePrompt"
import { Conversation } from "@grammyjs/conversations"
import { updateTherapyRequest } from "@/api/controllerTherapyRequests/updateTherapyRequest"
import { TherapyRequestDto } from "@/common/dto/therapyRequest.dto"
import { MyContext } from "@/common/types/myContext"
import { FORM_INPUT_TYPES } from "@/components/Form/enums/formInputTypes"
import { FORM_RESULT_STATUSES } from "@/components/Form/enums/formResultStatuses"
import { createForm } from "@/components/Form/form"
import { FormInputProps } from "@/components/Form/types/formInputProps"
import { BotConversation } from "../types/botConversation"
import { CONVERSATION_NAMES } from "../enums/conversationNames"
import { ConversationResult } from "../types/conversationResult"

const therapyRequestEdit: BotConversation = {
  getName() {
    return CONVERSATION_NAMES.THERAPY_REQUEST_EDIT
  },

  getConversation(therapyRequest: TherapyRequestDto, guard: CourseSubmitGuard) {
    return async (
      conversation: Conversation<MyContext>,
      ctx: MyContext
    ): Promise<ConversationResult | undefined> => {
      const inputs = [
        {
          name: "name",
          alias: "имя",
          default: therapyRequest.name,
          optional: true,
          type: FORM_INPUT_TYPES.STRING,
        },
        {
          name: "descr",
          alias: "запрос",
          default: therapyRequest.descr,
          optional: true,
          type: FORM_INPUT_TYPES.STRING,
        },
      ] as const

      const form = createForm(conversation, ctx, inputs)
      const formResult = await form.requestData()

      const current = form.currentContext
      if (formResult.status !== FORM_RESULT_STATUSES.FINISHED)
        return { ctx: current }
      if (!(await guard(current))) return { ctx: current, stepsBack: 2 }
      const outcome = await safeCourseExternal(
        conversation,
        "write",
        async () =>
          Boolean(
            await updateTherapyRequest(current, therapyRequest._id, {
              name: formResult.data.name,
              descr: formResult.data.descr,
            })
          )
      )
      if (outcome.kind === "success") {
        await current.reply("Заявка изменена.")
        return { ctx: current, stepsBack: 2 }
      }
      await reportCourseWriteFailure(
        current,
        outcome,
        "Не удалось изменить заявку."
      )
      return { ctx: current }
    }
  },
}

export default therapyRequestEdit
