import { passwordInvitations } from "@/common/middlewares/passwordInvitation"
import { getSafeErrorDetails } from "@/common/utils/getSafeErrorDetails"
import { autoRetry } from "@grammyjs/auto-retry"
import { conversations } from "@grammyjs/conversations"
import { sequentialize } from "@grammyjs/runner"
import {
  Bot,
  BotConfig,
  Composer,
  Context,
  GrammyError,
  HttpError,
  MiddlewareFn,
  session,
  StorageAdapter,
} from "grammy"
import { BOT_COMMANDS } from "@/common/enums/botCommands"
import { BOT_ERRORS } from "@/common/enums/botErrors"
import { BOT_TEXTS } from "@/common/enums/botTexts"
import { CONVERSATION_VERSION } from "@/common/consts/conversationVersion"
import { apiLoginByTelegram } from "@/common/middlewares/apiLoginByTelegram"
import { telegramContactLink } from "@/common/middlewares/telegramContactLink"
import { applicationMessageReply } from "@/common/middlewares/applicationMessageReply"
import {
  clearPendingRecovery,
  createInteractionRecoveryGate,
  dispatchPendingRecovery,
  isRecoveryMenuRegistrationRequired,
} from "@/common/middlewares/interactionRecovery"
import { syncRoleAwareCommandsOnChange } from "@/common/middlewares/roleAwareCommands"
import {
  UPDATE_WATCHDOG_MS,
  createUpdateWatchdog,
  isReleasedUpdate,
  skipSessionWriteIfReleased,
} from "@/common/middlewares/updateWatchdog"
import { getSessionKey } from "@/common/utils/getSessionKey"
import { closeCourseDetailMessage } from "@/common/utils/closeCourseDetailMessage"
import { MyContext } from "@/common/types/myContext"
import { SessionData, defaultSessionData } from "@/common/types/sessionData"
import {
  acknowledgeCallback,
  handleCallbackData,
  parseCallbackData,
} from "@/common/utils/callbackRouting"
import getAvailableCommandButtons from "@/common/utils/getAvailableCommandButtons"
import getFilterByCommand, {
  isCommandAddressedToOtherBot,
} from "@/common/utils/getFilterByCommand"
import {
  MANUAL_COMMAND_UNAVAILABLE_TEXT,
  getManualInstructionText,
} from "@/common/utils/manualCommand"
import { ReplyMarkup } from "@/common/utils/replyMarkup"
import { BotConversations } from "@/conversations"
import { CONVERSATION_NAMES } from "@/conversations/enums/conversationNames"
import { DatePicker } from "@/components/DatePicker/datePicker"

// Retry only Telegram rate limits (429 with a short retry_after). Network and
// 5xx errors are rethrown: retrying them can resend a message Telegram already
// delivered, and unbounded retries would stall long polling.
export const AUTO_RETRY_OPTIONS = {
  maxRetryAttempts: 3,
  maxDelaySeconds: 30,
  rethrowHttpErrors: true,
  rethrowInternalServerErrors: true,
}

export type CreateDomBotOptions = {
  token?: string
  botConfig?: BotConfig<MyContext>
  sessionStorage: StorageAdapter<SessionData>
  authMiddleware?: MiddlewareFn<MyContext>
  telegramLinkMiddleware?: MiddlewareFn<MyContext>
  applicationReplyMiddleware?: MiddlewareFn<MyContext>
  conversationVersion?: number
  updateTimeoutMs?: number
}

export { getSessionKey }

export function sessionInit(
  conversationVersion = CONVERSATION_VERSION
): SessionData {
  // NOTICE: should create a new object otherwise several chats might share the same session object in memory
  // https://grammy.dev/plugins/session#initial-session-data
  return {
    ...(structuredClone(defaultSessionData) as SessionData),
    interactionState: { conversationVersion },
  }
}

export function createDomBot({
  token = process.env.TOKEN || "",
  botConfig,
  sessionStorage,
  authMiddleware = apiLoginByTelegram,
  telegramLinkMiddleware = telegramContactLink,
  applicationReplyMiddleware = applicationMessageReply,
  conversationVersion = CONVERSATION_VERSION,
  updateTimeoutMs = UPDATE_WATCHDOG_MS,
}: CreateDomBotOptions): Bot<MyContext> {
  const domBot = new Bot<MyContext>(token, botConfig)
  domBot.api.config.use(autoRetry(AUTO_RETRY_OPTIONS))

  DatePicker.setBotInstance(domBot)

  domBot.use(sequentialize(getSessionKey))
  domBot.use(createUpdateWatchdog(updateTimeoutMs))

  domBot.use(
    session({
      getSessionKey,
      initial: () => sessionInit(conversationVersion),
      storage: sessionStorage,
    })
  )
  domBot.use(skipSessionWriteIfReleased)

  const routes = new Composer<MyContext>()
  const MenuContext = botConfig?.ContextConstructor ?? Context
  const openMainMenu = async (source: MyContext) => {
    if (!source.message || isReleasedUpdate(source)) return
    // The menu records its entry update for replay. Give it only a fresh
    // command and the authenticated session, never the password or its quote.
    const { message_id, date, chat, from } = source.message
    const text = "/" + BOT_COMMANDS.MENU
    const menu = new MenuContext(
      {
        update_id: source.update.update_id,
        message: {
          message_id,
          date,
          chat,
          from,
          text,
          entities: [{ type: "bot_command", offset: 0, length: text.length }],
        },
      },
      source.api,
      source.me
    ) as MyContext
    menu.session = source.session
    await routes.middleware()(menu, () => Promise.resolve())
  }

  domBot.use(
    passwordInvitations(
      sessionStorage,
      authMiddleware,
      conversationVersion,
      openMainMenu
    )
  )

  // Authentication and conversation routing apply only to eligible human chat
  // updates addressed to this bot. Ignored commands must not call dom-api.
  domBot.use(async (ctx, next) => {
    if (
      getSessionKey(ctx) !== undefined &&
      !ctx.from?.is_bot &&
      !isCommandAddressedToOtherBot(ctx)
    ) {
      await next()
    }
  })

  // Public application linking is verified directly from the Telegram update
  // before bot login so it cannot claim or create a DOM User.
  domBot.use(telegramLinkMiddleware)

  // Applicant replies to official application messages are handled before
  // DOM User authentication and can never create or authenticate a DOM User.
  domBot.use(applicationReplyMiddleware)

  /** API: login */
  domBot.use(authMiddleware, routes)

  routes.use(async (ctx, next) => {
    const key = getSessionKey(ctx)
    if (key && ctx.chat?.type === "private") {
      // Use the bot API outside the conversations v1 per-update interceptor.
      // A thrown transport error there would leave an unfinished replay slot.
      ctx.closeTrackedCourseDetail = (messageId, retainedContent) =>
        closeCourseDetailMessage(ctx, domBot.api, messageId, retainedContent)
      ctx.manualClientAttempt = async (operationId, attemptId) => {
        // Keep this marker outside the session snapshot saved after the update.
        // A lost session write must leave the earlier command retryable.
        const markerKey = "manual-client-attempt/" + key
        const previous = (await sessionStorage.read(markerKey))
          ?.manualClientAttempt
        if (attemptId) {
          if (isReleasedUpdate(ctx)) throw new Error("Released update")
          await sessionStorage.write(markerKey, {
            ...defaultSessionData,
            manualClientAttempt: { operationId, attemptId },
          })
          if (isReleasedUpdate(ctx)) throw new Error("Released update")
        }
        return previous?.operationId === operationId
          ? previous.attemptId
          : undefined
      }
    }
    await next()
  })

  /** CONVERSATIONS: init */
  routes.use(conversations())

  routes.use(createInteractionRecoveryGate(conversationVersion))
  routes.use(syncRoleAwareCommandsOnChange)

  /** COMMAND HANDLERS: start */
  routes.command(BOT_COMMANDS.START, async (ctx) => {
    try {
      await ctx.conversation.exit()
    } catch (error) {
      console.log(BOT_ERRORS.CONVERSATION_EXIT, getSafeErrorDetails(error))
    }

    delete ctx.session.menuDeepLink
    try {
      await ctx.reply(BOT_TEXTS.WELCOME, {
        reply_markup: getAvailableCommandButtons(ctx.session),
      })
      clearPendingRecovery(ctx)
    } catch (error) {
      console.error(
        "[interactionRecovery] start reply failed:",
        getSafeErrorDetails(error)
      )
    }
  })

  /** CONVERSATIONS: use */
  routes
    .filter(getFilterByCommand(BOT_COMMANDS.TERMS_AGREEMENT))
    .use(
      BotConversations.getMiddlewareByName(CONVERSATION_NAMES.TERMS_AGREEMENT)
    )

  routes
    .filter(getFilterByCommand(BOT_COMMANDS.REQUISITES))
    .use(BotConversations.getMiddlewareByName(CONVERSATION_NAMES.REQUISITES))

  routes
    .filter(async (ctx) => {
      return (
        isRecoveryMenuRegistrationRequired(ctx) ||
        getFilterByCommand(BOT_COMMANDS.MENU)(ctx)
      )
    })
    .use(
      BotConversations.getMiddlewareByName(CONVERSATION_NAMES.SELECT_MENU_ITEM)
    )

  routes.use(dispatchPendingRecovery)

  /* CALLBACKS */
  routes.on("callback_query:data", async (ctx: MyContext) => {
    // A current course prompt consumes its own callback inside the conversation.
    if (ctx.callbackQuery?.data?.startsWith("course:")) {
      await acknowledgeCallback(
        ctx,
        "Кнопка устарела. Используйте последнее сообщение или откройте /menu."
      )
      return
    }
    await acknowledgeCallback(ctx)
    const data = parseCallbackData(ctx.callbackQuery?.data)

    if (!data) {
      return
    }

    await handleCallbackData(ctx, data)
  })

  /** COMMAND HANDLERS */
  routes.command(BOT_COMMANDS.TERMS_AGREEMENT, async (ctx) => {
    await ctx.conversation.reenter(CONVERSATION_NAMES.TERMS_AGREEMENT)
  })

  /** COMMAND HANDLERS */
  routes.command(BOT_COMMANDS.REQUISITES, async (ctx) => {
    await ctx.conversation.enter(CONVERSATION_NAMES.REQUISITES, {
      overwrite: true,
    })
  })

  routes.command(BOT_COMMANDS.MENU, async (ctx) => {
    delete ctx.session.menuDeepLink
    await ctx.conversation.enter(CONVERSATION_NAMES.SELECT_MENU_ITEM)
  })

  routes.command(BOT_COMMANDS.MANUAL, async (ctx) => {
    try {
      await ctx.conversation.exit()
    } catch (error) {
      console.log(BOT_ERRORS.CONVERSATION_EXIT, getSafeErrorDetails(error))
    }

    await ctx.reply(
      getManualInstructionText(ctx.session.user?.roles) ||
        MANUAL_COMMAND_UNAVAILABLE_TEXT
    )
  })

  /** MESSAGE HANDLERS */

  routes.on("message", async (ctx) => {
    // const activeConversations = await ctx.conversation.active()
    // if (Object.keys(activeConversations).length === 0) {
    // }
    await ctx.reply(
      `${BOT_TEXTS.DEFAULT} \\- ${ReplyMarkup.bold(ctx.message.text)}` +
        `${ReplyMarkup.newLine}${BOT_TEXTS.RELOAD} /${BOT_COMMANDS.START}`,
      {
        reply_markup: getAvailableCommandButtons(ctx.session),
        ...ReplyMarkup.parseModeV2,
      }
    )
  })

  /** ERROR HANDLERS */
  domBot.catch((err) => {
    const ctx = err.ctx
    console.error(`${BOT_ERRORS.UPDATE} ${ctx.update.update_id}:`)
    const e = err.error
    if (e instanceof GrammyError) {
      console.error(`${BOT_ERRORS.REQUEST}:`, e.description)
    } else if (e instanceof HttpError) {
      console.error(`${BOT_ERRORS.UNAVAILABLE}:`, getSafeErrorDetails(e))
    } else {
      console.error(`${BOT_ERRORS.UNKNOWN}:`, getSafeErrorDetails(e))
    }
  })

  return domBot
}
