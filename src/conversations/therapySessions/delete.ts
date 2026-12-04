import { safeExternal } from "@/common/utils/safeExternal"
import { getSafeErrorDetails } from "@/common/utils/getSafeErrorDetails"
import { Conversation } from "@grammyjs/conversations"
import { deleteTherapySession } from "@/api/controllerTherapySessions/deleteTherapySession"
import { oneDayInMilliseconds } from "@/common/consts/oneDayInMilliseconds"
import { TherapySessionDto } from "@/common/dto/therapySession.dto"
import { BOT_ERRORS } from "@/common/enums/botErrors"
import { MyContext } from "@/common/types/myContext"
import { ReplyMarkup } from "@/common/utils/replyMarkup"
import { BotConversation } from "../types/botConversation"
import { CONVERSATION_NAMES } from "../enums/conversationNames"
import { ConversationResult } from "../types/conversationResult"
import type { CourseSubmitGuard } from "@/conversations/coursePrompt"

const therapySessionDelete: BotConversation = {
  getName() {
    return CONVERSATION_NAMES.THERAPY_SESSION_DELETE
  },

  getConversation(
    session: Pick<TherapySessionDto, "_id" | "createdAt">,
    guard?: CourseSubmitGuard
  ) {
    return async (
      conversation: Conversation<MyContext>,
      ctx: MyContext
    ): Promise<ConversationResult | undefined> => {
      if (guard && !(await guard(ctx))) return { ctx, stepsBack: 2 }
      let result = false

      try {
        // conversation.now() keeps the replayed branch equal to the first run
        const deletionIsAvailable =
          (await conversation.now()) - new Date(session.createdAt).getTime() <
          oneDayInMilliseconds * 7

        result = deletionIsAvailable
          ? await safeExternal(conversation, async () => {
              return await deleteTherapySession(ctx, session._id)
            })
          : false
      } catch (e) {
        conversation.log(BOT_ERRORS.REQUEST, getSafeErrorDetails(e))
      } finally {
        if (result === true) {
          await ctx.reply("*Сессия удалена*", ReplyMarkup.parseModeV2)
        } else {
          await ctx.reply(
            "*Сессию удалить не удалось*",
            ReplyMarkup.parseModeV2
          )
        }
      }

      return result
        ? {
            stepsBack: guard ? 2 : 4,
          }
        : undefined
    }
  },
}

export default therapySessionDelete
