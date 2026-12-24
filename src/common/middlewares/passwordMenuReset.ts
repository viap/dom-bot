import { Context, MiddlewareFn, NextFunction } from "grammy"
import { BOT_COMMANDS } from "@/common/enums/botCommands"
import { MyContext } from "@/common/types/myContext"
import { SessionData } from "@/common/types/sessionData"
import { APPLICATION_THREADS_BUTTON_TEXT } from "@/common/utils/applicationMessaging"
import { acknowledgeCallback } from "@/common/utils/callbackRouting"
import { getLeadingCommand } from "@/common/utils/getFilterByCommand"
import { getSafeErrorDetails } from "@/common/utils/getSafeErrorDetails"
import { createAccessKey } from "@/common/utils/interactionIdentity"
import MenuBlock from "@/components/MenuBlock/menuBlock"
import { CONVERSATION_NAMES } from "@/conversations/enums/conversationNames"
import { CONVERSATION_TERMS_TEXTS } from "@/conversations/enums/conversationTermsTexts"
import { getMenuForCurrentProfile } from "@/conversations/others/selectMenuItem"
import {
  clearReplySelection,
  getApplicationReplyPayload,
} from "./applicationMessageReply"
import {
  getTelegramContactCallback,
  getTelegramContactStartToken,
} from "./telegramContactLink"
import { throwIfUpdateReleased } from "./updateWatchdog"

type Attempt = {
  mode: "auto" | "command" | "choice"
  delivered?: BOT_COMMANDS
}

// The conversations plugin copies enumerable context properties into replay.
const attempts = new WeakMap<MyContext, Attempt>()
const stop = async () => undefined
const menuText = "/" + BOT_COMMANDS.MENU

export function clearPasswordReset(session: SessionData) {
  delete session.awaitingPasswordMenuReset
  delete session.passwordResetScreen
}

function currentScreen(ctx: MyContext, version: number) {
  const session = ctx.session
  const state = session.interactionState
  return !!(
    "conversation" in session &&
    session.conversation &&
    session.user &&
    session.passwordResetScreen ===
      (session.hasTermsAgreement ? "menu" : "terms") &&
    state?.conversationVersion === version &&
    !state.pendingRecovery &&
    state.accessKey === createAccessKey(session.user, session.psychologist)
  )
}

function isDisplayedChoice(ctx: MyContext, text: string) {
  if (ctx.session.passwordResetScreen === "terms") {
    return (
      text === CONVERSATION_TERMS_TEXTS.YES ||
      text === CONVERSATION_TERMS_TEXTS.NO
    )
  }
  const user = ctx.session.user
  if (!user) return false
  return MenuBlock.firstPageLabels(
    getMenuForCurrentProfile(ctx),
    user.roles
  ).includes(text)
}

function rememberAvailability(session: SessionData) {
  const previous = session.applicationMessaging
  const { hasThreads, threadAvailabilityCheckedAt } = previous ?? {}
  return () => {
    const current = session.applicationMessaging
    if (!current) return
    if (hasThreads === undefined) delete current.hasThreads
    else current.hasThreads = hasThreads
    if (threadAvailabilityCheckedAt === undefined)
      delete current.threadAvailabilityCheckedAt
    else current.threadAvailabilityCheckedAt = threadAvailabilityCheckedAt
    if (!previous && !Object.keys(current).length)
      delete session.applicationMessaging
  }
}

export function cleanMessage(
  source: MyContext,
  text: string,
  Constructor: new (...args: ConstructorParameters<typeof Context>) => Context
): MyContext | undefined {
  const msg = source.message ?? source.callbackQuery?.message
  const actor = source.from
  if (!msg?.date || !msg.message_id || !actor || actor.is_bot || !source.chat)
    return
  const { id, is_bot, first_name, last_name, username } = actor
  const { message_id, date, chat } = msg
  if (chat.type === "channel") return
  // Keep only chat identity. In particular, a callback message is authored
  // by the bot, but the actor for authentication is the person who clicked.
  const clean = new Constructor(
    {
      update_id: source.update.update_id,
      message: {
        message_id,
        date,
        text,
        chat:
          chat.type === "private"
            ? { id: chat.id, type: chat.type, first_name }
            : { id: chat.id, type: chat.type, title: chat.title },
        from: {
          id,
          is_bot,
          first_name,
          ...(last_name !== undefined && { last_name }),
          ...(username !== undefined && { username }),
        },
        ...(text.startsWith("/") && {
          entities: [{ type: "bot_command", offset: 0, length: text.length }],
        }),
      },
    },
    source.api,
    source.me
  ) as MyContext
  clean.session = source.session
  return clean
}

export function createPasswordMenuReset(
  version: number,
  Constructor: new (...args: ConstructorParameters<typeof Context>) => Context,
  dispatch: MiddlewareFn<MyContext>,
  link: MiddlewareFn<MyContext>,
  application: MiddlewareFn<MyContext>
) {
  return async (ctx: MyContext, discard: (id: number) => Promise<void>) => {
    const msg = ctx.message ?? ctx.editedMessage
    if (
      msg &&
      (ctx.editedMessage ||
        "quote" in msg ||
        "external_reply" in msg ||
        "forward_origin" in msg ||
        msg.forward_date ||
        msg.forward_from ||
        msg.forward_from_chat ||
        msg.forward_sender_name ||
        msg.is_automatic_forward)
    ) {
      await discard(msg.message_id)
      return
    }

    const callback = ctx.callbackQuery?.data
    const reply = msg?.reply_to_message
    const text = ctx.message?.text ?? ""
    if (
      ctx.chat?.type === "private" &&
      ((!reply && text === text.trim() && getTelegramContactStartToken(ctx)) ||
        getTelegramContactCallback(ctx))
    ) {
      await link(ctx, stop)
      return
    }
    if (
      callback?.startsWith("appcontact:") ||
      callback?.startsWith("appmsg:")
    ) {
      await acknowledgeCallback(ctx)
      return
    }
    if (msg && /^\/start(?:@\w+)?\s+app_/i.test(text.trimStart())) {
      await discard(msg.message_id)
      return
    }
    if (
      reply?.reply_markup?.inline_keyboard.some((row) =>
        row.some(
          (button) =>
            "callback_data" in button &&
            button.callback_data.startsWith("appmsg:")
        )
      )
    ) {
      if (
        reply.from?.id === ctx.me.id &&
        !getLeadingCommand(ctx) &&
        getApplicationReplyPayload(ctx)
      ) {
        await application(ctx, stop)
      } else if (msg) await discard(msg.message_id)
      return
    }

    const command =
      !reply && /^\/(menu|start|terms|manual|requisites)(?:@(\w+))?$/.exec(text)
    const displayed = currentScreen(ctx, version)
    let mode: Attempt["mode"]
    let input: string
    if (
      command &&
      (!command[2] ||
        command[2].toLowerCase() === ctx.me.username.toLowerCase())
    ) {
      mode = "command"
      input = "/" + command[1]
    } else if (displayed && !reply && text && isDisplayedChoice(ctx, text)) {
      mode = "choice"
      input = text
    } else {
      if (msg) await discard(msg.message_id)
      else if (ctx.callbackQuery) await acknowledgeCallback(ctx)
      else return
      if (displayed) return
      mode = "auto"
      input = menuText
    }
    throwIfUpdateReleased(ctx)
    const clean = cleanMessage(ctx, input, Constructor)
    if (!clean) return
    if (mode === "choice") {
      clearReplySelection(ctx)
      if (
        input === APPLICATION_THREADS_BUTTON_TEXT &&
        ctx.chat?.type === "private"
      ) {
        clearPasswordReset(ctx.session)
        await application(clean, stop)
        return
      }
    }

    const restore =
      ctx.session.passwordResetScreen && rememberAvailability(ctx.session)
    attempts.set(clean, { mode })
    try {
      await dispatch(clean, stop)
    } finally {
      // Authentication can fail after /menu refreshed availability but before
      // replacing the old keyboard. Never restore an old reply selection.
      if (ctx.session.passwordResetScreen && !attempts.get(clean)?.delivered)
        restore?.()
      attempts.delete(clean)
    }
  }
}

export function markResetDelivery(ctx: MyContext, command: BOT_COMMANDS) {
  const attempt = attempts.get(ctx)
  if (attempt) {
    throwIfUpdateReleased(ctx)
    attempt.delivered = command
  }
}

function onlyActive(active: Record<string, number>, name: CONVERSATION_NAMES) {
  return active[name] === 1 && Object.keys(active).length === 1
}

// Called after authentication and compatibility checks, while conversation
// state is still unpacked, before any registered dialog can consume the event.
export async function routePasswordReset(
  ctx: MyContext,
  next: NextFunction,
  active: Record<string, number>,
  reset: boolean
) {
  const attempt = attempts.get(ctx)
  if (!attempt) return next()
  throwIfUpdateReleased(ctx)
  const session = ctx.session
  const pending = session.interactionState?.pendingRecovery
  if (attempt.mode === "choice") {
    if (
      !reset &&
      !pending &&
      onlyActive(active, CONVERSATION_NAMES.SELECT_MENU_ITEM)
    ) {
      clearPasswordReset(session)
      return next()
    }
    // This is our own new context. Never replay an obsolete choice, even as
    // the entry update of a replacement conversation.
    attempt.mode = "auto"
    const msg = ctx.message
    if (!msg) return
    msg.text = menuText
    msg.entities = [{ type: "bot_command", offset: 0, length: menuText.length }]
  }

  delete session.passwordResetScreen
  delete session.menuDeepLink
  await ctx.conversation.exit()
  try {
    await next()
    throwIfUpdateReleased(ctx)
    const delivered = attempt.delivered
    const waiting = await ctx.conversation.active()
    if (
      delivered &&
      !session.interactionState?.pendingRecovery &&
      (delivered !== BOT_COMMANDS.MENU ||
        onlyActive(waiting, CONVERSATION_NAMES.SELECT_MENU_ITEM)) &&
      (delivered !== BOT_COMMANDS.TERMS_AGREEMENT ||
        session.hasTermsAgreement ||
        onlyActive(waiting, CONVERSATION_NAMES.TERMS_AGREEMENT))
    ) {
      if (attempt.mode === "command") clearPasswordReset(session)
      else
        session.passwordResetScreen = session.hasTermsAgreement
          ? "menu"
          : "terms"
      return
    }
  } catch (error) {
    console.error(
      "[passwordMenuReset] replacement failed:",
      getSafeErrorDetails(error)
    )
  }
  await ctx.conversation.exit()
  if (pending && session.interactionState)
    session.interactionState.pendingRecovery = pending
}
