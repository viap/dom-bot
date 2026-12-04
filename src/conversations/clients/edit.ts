import { safeCourseExternal } from "@/api/common/courseOutcome"
import { editClientEntry } from "@/api/controllerPsychologists/clientEntry"
import type { ClientDto } from "@/common/dto/client.dto"
import { FORM_INPUT_TYPES } from "@/components/Form/enums/formInputTypes"
import { FORM_RESULT_STATUSES } from "@/components/Form/enums/formResultStatuses"
import { createForm } from "@/components/Form/form"
import {
  reportCourseWriteFailure,
  type CourseSubmitGuard,
} from "@/conversations/coursePrompt"
import { CONVERSATION_NAMES } from "../enums/conversationNames"
import type { BotConversation } from "../types/botConversation"

const clientEdit: BotConversation = {
  getName: () => CONVERSATION_NAMES.CLIENT_EDIT,
  getConversation:
    (client: ClientDto & { clientEntryId: string }, guard: CourseSubmitGuard) =>
    async (conversation, ctx) => {
      const form = createForm(conversation, ctx, [
        {
          name: "descr",
          alias: "описание",
          type: FORM_INPUT_TYPES.STRING,
          owner: client.user.name,
        },
      ] as const)
      const result = await form.requestData()
      const current = form.currentContext
      if (result.status !== FORM_RESULT_STATUSES.FINISHED)
        return { ctx: current }
      if (!(await guard(current))) return { ctx: current, stepsBack: 2 }
      const outcome = await safeCourseExternal(conversation, "write", () =>
        editClientEntry(current, client.clientEntryId, {
          descr: result.data.descr,
        })
      )
      if (outcome.kind === "success") {
        await current.reply("Описание изменено.")
        return { ctx: current, stepsBack: 2 }
      }
      await reportCourseWriteFailure(
        current,
        outcome,
        "Не удалось изменить описание."
      )
      return { ctx: current }
    },
}

export default clientEdit
