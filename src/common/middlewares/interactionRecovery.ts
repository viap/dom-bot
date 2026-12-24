import { getSafeErrorDetails } from "@/common/utils/getSafeErrorDetails"
import { BOT_COMMANDS } from "@/common/enums/botCommands"
import { BOT_ERRORS } from "@/common/enums/botErrors"
import { BOT_TEXTS } from "@/common/enums/botTexts"
import { MyContext } from "@/common/types/myContext"
import { InteractionState, PendingRecovery } from "@/common/types/sessionData"
import {
  acknowledgeCallback,
  handleCallbackData,
  parseCallbackData,
} from "@/common/utils/callbackRouting"
import { getLeadingCommand } from "@/common/utils/getFilterByCommand"
import { createAccessKey } from "@/common/utils/interactionIdentity"
import {
  closeCourseDetailMessage,
  retryCourseDetailCleanup,
} from "@/common/utils/closeCourseDetailMessage"
import { CONVERSATION_NAMES } from "@/conversations/enums/conversationNames"
import {
  markResetDelivery,
  routePasswordReset,
} from "@/common/middlewares/passwordMenuReset"
import {
  consumeReleasedSessionKey,
  throwIfUpdateReleased,
} from "@/common/middlewares/updateWatchdog"
import { NextFunction } from "grammy"

const EXPLICIT_RECOVERY_COMMANDS = new Set<string>([
  BOT_COMMANDS.MANUAL,
  BOT_COMMANDS.REQUISITES,
  BOT_COMMANDS.TERMS_AGREEMENT,
])

export function createInteractionRecoveryGate(conversationVersion: number) {
  return async (ctx: MyContext, next: NextFunction): Promise<void> => {
    // The watchdog released this user's last update: its conversation may be
    // stuck in a replay that would hang again on every update.
    const released = consumeReleasedSessionKey(ctx)
    const user = ctx.session.user
    if (!user) {
      if (ctx.session.awaitingPasswordMenuReset) return
      await next()
      return
    }

    const accessKey = createAccessKey(user, ctx.session.psychologist)

    const active = await ctx.conversation.active()
    const interruptedConversation = Object.values(active).some(
      (count) => count > 0
    )
    const previous = ctx.session.interactionState
    const versionMismatch =
      previous?.conversationVersion !== conversationVersion
    const accessMismatch =
      previous?.accessKey !== undefined && previous.accessKey !== accessKey
    const unknownAccessWithHistory =
      previous?.accessKey === undefined && interruptedConversation
    const stuckConversation = released && interruptedConversation
    const reset =
      versionMismatch ||
      accessMismatch ||
      unknownAccessWithHistory ||
      stuckConversation
    const command = getLeadingCommand(ctx)
    await retryCourseDetailCleanup(ctx)
    throwIfUpdateReleased(ctx)
    const closeForReset =
      ctx.session.awaitingPasswordMenuReset &&
      (previous?.accessKey === undefined || accessMismatch)
    const detailMessageId = ctx.session.courseDetailMessageId
    if (
      detailMessageId !== undefined &&
      (reset ||
        closeForReset ||
        command === BOT_COMMANDS.MENU ||
        command === BOT_COMMANDS.START)
    ) {
      await closeCourseDetailMessage(
        ctx,
        ctx.api,
        detailMessageId,
        reset || closeForReset
          ? undefined
          : ctx.session.courseDetailRetainedContent
      )
    }
    let pending = previous?.pendingRecovery

    if (reset) {
      if (interruptedConversation) {
        await ctx.conversation.exit()
      }

      pending = pending || {
        reason: stuckConversation
          ? "stuck"
          : versionMismatch
          ? "release"
          : "access",
        interruptedConversation,
      }
      delete ctx.session.menuDeepLink
    }

    const interactionState: InteractionState = {
      ...previous,
      conversationVersion,
      accessKey,
      pendingRecovery: pending,
    }
    if (!pending) {
      delete interactionState.pendingRecovery
    }
    Object.assign(ctx.session, { interactionState })

    throwIfUpdateReleased(ctx)
    await routePasswordReset(ctx, next, active, reset)
  }
}

export function isRecoveryMenuRegistrationRequired(ctx: MyContext): boolean {
  if (!ctx.session.interactionState?.pendingRecovery) {
    return false
  }

  const command = getLeadingCommand(ctx)
  return (
    command !== BOT_COMMANDS.START &&
    !EXPLICIT_RECOVERY_COMMANDS.has(command || "")
  )
}

export async function dispatchPendingRecovery(
  ctx: MyContext,
  next: NextFunction
): Promise<void> {
  const pending = ctx.session.interactionState?.pendingRecovery
  if (!pending) {
    await next()
    return
  }

  const command = getLeadingCommand(ctx)
  if (EXPLICIT_RECOVERY_COMMANDS.has(command || "")) {
    try {
      await next()
      clearPendingRecovery(ctx)
    } catch (error) {
      console.error(
        "[interactionRecovery] explicit recovery route failed:",
        getSafeErrorDetails(error)
      )
    }
    return
  }

  if (ctx.callbackQuery) {
    await acknowledgeCallback(ctx)
    try {
      delete ctx.session.menuDeepLink
      throwIfUpdateReleased(ctx)
      await ctx.reply(getRecoveryText(pending))
      throwIfUpdateReleased(ctx)
      const callbackData = parseCallbackData(ctx.callbackQuery.data)
      const handled = callbackData
        ? await handleCallbackData(ctx, callbackData)
        : false

      throwIfUpdateReleased(ctx)
      if (!handled) {
        await ctx.conversation.enter(CONVERSATION_NAMES.SELECT_MENU_ITEM, {
          overwrite: true,
        })
      }
      throwIfUpdateReleased(ctx)
      clearPendingRecovery(ctx)
    } catch (error) {
      console.error(
        "[interactionRecovery] callback recovery failed:",
        getSafeErrorDetails(error)
      )
      await exitPartialRecovery(ctx)
    }
    return
  }

  delete ctx.session.menuDeepLink

  try {
    throwIfUpdateReleased(ctx)
    await ctx.reply(getRecoveryText(pending))
    throwIfUpdateReleased(ctx)
    await ctx.conversation.enter(CONVERSATION_NAMES.SELECT_MENU_ITEM, {
      overwrite: true,
    })
    throwIfUpdateReleased(ctx)
    markResetDelivery(ctx, BOT_COMMANDS.MENU)
    clearPendingRecovery(ctx)
  } catch (error) {
    console.error(
      "[interactionRecovery] menu recovery failed:",
      getSafeErrorDetails(error)
    )
    await exitPartialRecovery(ctx)
  }
}

export function clearPendingRecovery(ctx: MyContext): void {
  const current = ctx.session.interactionState
  if (!current?.pendingRecovery) {
    return
  }

  const { pendingRecovery: _pendingRecovery, ...interactionState } = current
  Object.assign(ctx.session, { interactionState })
}

async function exitPartialRecovery(ctx: MyContext): Promise<void> {
  try {
    await ctx.conversation.exit()
  } catch (exitError) {
    console.error(BOT_ERRORS.CONVERSATION_EXIT, getSafeErrorDetails(exitError))
  }
}

function getRecoveryText(pending: PendingRecovery): BOT_TEXTS {
  if (pending.reason === "stuck") {
    return BOT_TEXTS.RECOVERY_STUCK
  }

  if (pending.reason === "release") {
    return pending.interruptedConversation
      ? BOT_TEXTS.RECOVERY_RELEASE_INTERRUPTED
      : BOT_TEXTS.RECOVERY_RELEASE
  }

  return pending.interruptedConversation
    ? BOT_TEXTS.RECOVERY_ACCESS_INTERRUPTED
    : BOT_TEXTS.RECOVERY_ACCESS
}
