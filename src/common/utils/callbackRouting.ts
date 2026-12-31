import { isReminderLink } from "@/api/controllerTherapyRequests/reminderTherapyRequest"
import type { ReminderLink } from "@/common/dto/therapyRequest.dto"
import { isCourseId } from "@/api/common/courseResponse"
import { BOT_COMMANDS } from "@/common/enums/botCommands"
import { BOT_ERRORS } from "@/common/enums/botErrors"
import { MyContext } from "@/common/types/myContext"
import { PrimitiveValues } from "@/common/types/primitiveValues"
import { MENU_ITEM_TYPES } from "@/components/MenuBlock/enums/menuItemTypes"
import { CONVERSATION_NAMES } from "@/conversations/enums/conversationNames"

export type CallbackData = {
  [key: string]: PrimitiveValues | Array<PrimitiveValues>
}

export function parseCallbackData(data?: string): CallbackData | undefined {
  try {
    return JSON.parse(data || "")
  } catch {
    return undefined
  }
}

export async function handleCallbackData(
  ctx: MyContext,
  data: CallbackData
): Promise<boolean> {
  if (data.command) {
    switch (data.command) {
      case BOT_COMMANDS.MENU:
        await ctx.conversation.reenter(CONVERSATION_NAMES.SELECT_MENU_ITEM)
        return true
      case BOT_COMMANDS.TERMS_AGREEMENT:
        await ctx.conversation.reenter(CONVERSATION_NAMES.TERMS_AGREEMENT)
        return true
    }
  } else if (Array.isArray(data.tr)) {
    const [route, requestId, assignmentRevision] = data.tr
    const reminder = { route, requestId, assignmentRevision } as ReminderLink
    if (
      data.tr.length !== 3 ||
      !isReminderLink(reminder) ||
      ctx.chat?.type !== "private"
    )
      return false
    ctx.session.menuDeepLink = { reminder }
    await ctx.conversation.reenter(CONVERSATION_NAMES.SELECT_MENU_ITEM)
    return true
  } else if (Array.isArray(data.requestCard)) {
    const [requestId, revision] = data.requestCard
    if (
      data.requestCard.length !== 2 ||
      !isCourseId(requestId) ||
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision < 1
    )
      return false
    ctx.session.menuDeepLink = { requestCard: { requestId, revision } }
    await ctx.conversation.reenter(CONVERSATION_NAMES.SELECT_MENU_ITEM)
    return true
  } else if (data.goTo) {
    switch (data.goTo) {
      case MENU_ITEM_TYPES.THERAPY_REQUESTS_NEW:
        Object.assign(ctx.session, {
          menuDeepLink: { goTo: data.goTo },
        })
        await ctx.conversation.reenter(CONVERSATION_NAMES.SELECT_MENU_ITEM)
        return true
    }
  }

  // Callback data is user-controlled and may carry ids; it is not logged.
  console.log(BOT_ERRORS.UNKNOWN_CALLBACK)
  return false
}

export async function acknowledgeCallback(
  ctx: MyContext,
  text?: string
): Promise<void> {
  if (ctx.callbackQuery) {
    await ctx
      .answerCallbackQuery(text ? { text } : undefined)
      .catch(() => undefined)
  }
}
