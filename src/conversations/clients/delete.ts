import { safeCourseExternal } from "@/api/common/courseOutcome"
import { deleteClientEntry } from "@/api/controllerPsychologists/clientEntry"
import type { ClientDto } from "@/common/dto/client.dto"
import {
  reportCourseWriteFailure,
  type CourseSubmitGuard,
} from "@/conversations/coursePrompt"
import { CONVERSATION_NAMES } from "../enums/conversationNames"
import type { BotConversation } from "../types/botConversation"

const clientDelete: BotConversation = {
  getName: () => CONVERSATION_NAMES.CLIENT_DELETE,
  getConversation:
    (
      client: ClientDto & { clientEntryId: string },
      guard?: CourseSubmitGuard
    ) =>
    async (conversation, ctx) => {
      if (guard && !(await guard(ctx))) return { ctx, stepsBack: 2 }
      const outcome = await safeCourseExternal(conversation, "write", () =>
        deleteClientEntry(ctx, client.clientEntryId)
      )
      if (outcome.kind === "success") {
        await ctx.reply("Карточка клиента удалена.")
        return { stepsBack: 2 }
      }
      await reportCourseWriteFailure(
        ctx,
        outcome,
        "Не удалось удалить карточку клиента."
      )
    },
}

export default clientDelete
