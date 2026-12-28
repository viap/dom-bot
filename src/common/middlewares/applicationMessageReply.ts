import {
  ApplicationMessageThread,
  listApplicationMessageThreads,
  receiveApplicationMessageReply,
} from "@/api/controllerApplicationMessages/applicationMessages"
import { BOT_COMMANDS } from "@/common/enums/botCommands"
import { BOT_TEXTS } from "@/common/enums/botTexts"
import { MyContext } from "@/common/types/myContext"
import {
  APPLICATION_REPLY_CANCEL_TEXT,
  APPLICATION_THREADS_BUTTON_TEXT,
  applicationMainCallback,
  applicationReplyCallback,
  applicationThreadsCallback,
  getApplicationReplyPromptKeyboard,
  getApplicationReplySuccessKeyboard,
  parseApplicationMessageAction,
} from "@/common/utils/applicationMessaging"
import { parseCallbackData } from "@/common/utils/callbackRouting"
import {
  getUpdateAbortSignal,
  isReleasedUpdate,
} from "@/common/middlewares/updateWatchdog"
import { getLeadingCommand } from "@/common/utils/getFilterByCommand"
import { InlineKeyboard, NextFunction } from "grammy"

export const APPLICATION_MESSAGE_MAX_LENGTH = 3_500
const REPLY_SELECTION_TTL_MS = 15 * 60 * 1000
const THREAD_AVAILABILITY_TTL_MS = 60 * 1000
const TRANSCRIPT_CHUNK_LIMIT = 3_800
const TRANSCRIPT_SEPARATOR = "\n\n────────\n\n"

type ApplicationMessagingDependencies = {
  listThreads: typeof listApplicationMessageThreads
  receiveReply: typeof receiveApplicationMessageReply
  now: () => number
}

const defaultDependencies: ApplicationMessagingDependencies = {
  listThreads: listApplicationMessageThreads,
  receiveReply: receiveApplicationMessageReply,
  now: Date.now,
}

const FORM_TYPE_LABELS: Record<string, string> = {
  general: "Общее обращение",
  partnership: "Партнёрство",
  program_enrollment: "Запись на программу",
  event_registration: "Запись на мероприятие",
  corporate_training: "Корпоративное обучение",
  specialist_request: "Подбор специалиста",
  supervision: "Супервизия",
}

export function getApplicationReplyPayload(ctx: MyContext) {
  const message = ctx.message
  const repliedMessage = message?.reply_to_message
  if (
    ctx.chat?.type !== "private" ||
    !ctx.from ||
    ctx.from.is_bot ||
    !repliedMessage?.from?.is_bot ||
    !repliedMessage.reply_markup?.inline_keyboard.some((row) =>
      row.some((button) => {
        if (!("callback_data" in button)) return false
        const action = parseApplicationMessageAction(button.callback_data)
        return action?.type === "reply"
      })
    ) ||
    !message
  ) {
    return null
  }

  return {
    privateChatId: String(ctx.chat.id),
    telegramUserId: String(ctx.from.id),
    telegramMessageId: message.message_id,
    replyToTelegramMessageId: repliedMessage.message_id,
    text: message.text,
  }
}

export function createApplicationMessageReplyMiddleware(
  dependencies: Partial<ApplicationMessagingDependencies> = {}
) {
  const deps = { ...defaultDependencies, ...dependencies }
  return async (ctx: MyContext, next: NextFunction) => {
    if (isReleasedUpdate(ctx)) return
    if (ctx.chat?.type !== "private" || !ctx.from || ctx.from.is_bot) {
      return next()
    }

    const command = getLeadingCommand(ctx)
    const payload = command ? null : getApplicationReplyPayload(ctx)
    if (payload) {
      const handled = await handleNativeReply(ctx, payload, deps)
      if (handled) return
      return next()
    }

    const action = parseApplicationMessageAction(ctx.callbackQuery?.data)
    if (action) {
      await ctx
        .answerCallbackQuery({}, getUpdateAbortSignal(ctx))
        .catch(() => undefined)
      if (isReleasedUpdate(ctx)) return
      switch (action.type) {
        case "reply":
          await selectApplicationThread(ctx, action.applicationId, deps)
          return
        case "threads":
          await showApplicationThreads(ctx, action.page, deps)
          return
        case "main":
          clearReplySelection(ctx)
          await showApplicantMainMenu(ctx)
          return
        case "cancel":
          clearReplySelection(ctx)
          await replyOnce(ctx, BOT_TEXTS.APPLICATION_REPLY_CANCELLED)
          return
      }
    }

    if (ctx.callbackQuery?.data?.startsWith("appmsg:")) {
      await ctx
        .answerCallbackQuery({}, getUpdateAbortSignal(ctx))
        .catch(() => undefined)
      return
    }

    const callbackCommand = parseCallbackData(ctx.callbackQuery?.data)?.command
    const opensMenu =
      command === BOT_COMMANDS.MENU || callbackCommand === BOT_COMMANDS.MENU
    if (command === BOT_COMMANDS.START || opensMenu) {
      clearReplySelection(ctx)
      const availability = ctx.session.applicationMessaging
      const availabilityIsStale =
        !availability?.threadAvailabilityCheckedAt ||
        deps.now() - availability.threadAvailabilityCheckedAt >=
          THREAD_AVAILABILITY_TTL_MS
      if (
        opensMenu &&
        availability?.hasThreads !== true &&
        availabilityIsStale
      ) {
        await refreshThreadAvailability(ctx, deps)
      }
      if (isReleasedUpdate(ctx)) return
      return next()
    }

    if (ctx.message?.text === APPLICATION_THREADS_BUTTON_TEXT) {
      await showApplicationThreads(ctx, 0, deps)
      return
    }

    if (ctx.session.applicationMessaging?.selectedApplicationId) {
      const eligibleText = ctx.message?.text
      if (!eligibleText || command || ctx.callbackQuery) {
        clearReplySelection(ctx)
        return next()
      }
      await handleSelectedThreadReply(ctx, deps)
      return
    }

    return next()
  }
}

export const applicationMessageReply = createApplicationMessageReplyMiddleware()

async function handleNativeReply(
  ctx: MyContext,
  payload: NonNullable<ReturnType<typeof getApplicationReplyPayload>>,
  deps: ApplicationMessagingDependencies
): Promise<boolean> {
  if ((payload.text?.length || 0) > APPLICATION_MESSAGE_MAX_LENGTH) {
    await replyOnce(ctx, BOT_TEXTS.APPLICATION_REPLY_TOO_LONG)
    return true
  }
  const result = await receiveReplyOnce(ctx, payload, deps)
  if (isReleasedUpdate(ctx)) return true
  if (result?.accepted === false) return false
  await showReplyResult(ctx, result, result?.applicationId, false)
  return true
}

type ReplyResult = Awaited<ReturnType<typeof receiveApplicationMessageReply>>

async function receiveReplyOnce(
  ctx: MyContext,
  payload: Parameters<typeof receiveApplicationMessageReply>[0],
  deps: ApplicationMessagingDependencies
): Promise<ReplyResult | undefined> {
  if (isReleasedUpdate(ctx)) return
  try {
    return await deps.receiveReply(payload)
  } catch {
    // Even a server/DB error may follow a successful insert. Only a complete
    // response can establish the result; never log input or transport bodies.
    console.error("[applicationMessageReply] reply_outcome_unknown")
    return undefined
  }
}

async function showReplyResult(
  ctx: MyContext,
  result: ReplyResult | undefined,
  applicationId: string | undefined,
  selected: boolean
) {
  if (isReleasedUpdate(ctx)) return
  if (result?.accepted === false) {
    clearReplySelection(ctx)
    await replyOnce(ctx, BOT_TEXTS.APPLICATION_THREAD_UNAVAILABLE)
  } else if (result?.accepted === true && result.stored === true) {
    clearReplySelection(ctx)
    ctx.session.applicationMessaging = {
      ...ctx.session.applicationMessaging,
      hasThreads: true,
    }
    await replyOnce(
      ctx,
      BOT_TEXTS.APPLICATION_REPLY_RECEIVED,
      applicationId
        ? { reply_markup: getApplicationReplySuccessKeyboard(applicationId) }
        : undefined
    )
  } else if (result?.accepted === true && result.reason === "text_required") {
    await replyOnce(
      ctx,
      BOT_TEXTS.APPLICATION_REPLY_TEXT_ONLY,
      selected
        ? { reply_markup: getApplicationReplyPromptKeyboard() }
        : undefined
    )
  } else {
    // Keep the original selection and its expiry. Viewing history is a
    // separate read and must never resubmit this message.
    await replyOnce(ctx, BOT_TEXTS.APPLICATION_REPLY_UNKNOWN, {
      reply_markup: new InlineKeyboard().text(
        APPLICATION_THREADS_BUTTON_TEXT,
        applicationThreadsCallback()
      ),
    })
  }
}

async function selectApplicationThread(
  ctx: MyContext,
  applicationId: string,
  deps: ApplicationMessagingDependencies
) {
  if (isReleasedUpdate(ctx)) return
  const selected = ctx.session.applicationMessaging?.selectedApplicationId
  if (selected && selected !== applicationId) {
    clearReplySelection(ctx)
    try {
      if (!ctx.persistApplicationReplyReset)
        throw new Error("Missing session persistence")
      await ctx.persistApplicationReplyReset()
    } catch {
      console.error("[applicationMessageReply] selection_reset_unconfirmed")
      await replyOnce(ctx, BOT_TEXTS.APPLICATION_THREAD_SWITCH_UNKNOWN)
      return
    }
  }
  if (isReleasedUpdate(ctx)) return
  let response: Awaited<ReturnType<typeof listApplicationMessageThreads>>
  try {
    response = await deps.listThreads({
      ...getTelegramIdentity(ctx),
      applicationId,
      page: 0,
    })
  } catch {
    console.error("[applicationMessageReply] thread_read_failed")
    await replyOnce(ctx, BOT_TEXTS.APPLICATION_THREADS_FAILED)
    return
  }
  if (isReleasedUpdate(ctx)) return
  const thread = response.threads.find(
    (candidate) => candidate.applicationId === applicationId
  )
  if (!response.enabled || !thread) {
    clearReplySelection(ctx)
    await replyOnce(ctx, BOT_TEXTS.APPLICATION_THREAD_UNAVAILABLE)
    return
  }

  try {
    for (const chunk of formatApplicationThreadTranscript(thread)) {
      if (!(await replyOnce(ctx, chunk))) return
    }
    if (
      !(await replyOnce(ctx, BOT_TEXTS.APPLICATION_REPLY_PROMPT, {
        reply_markup: getApplicationReplyPromptKeyboard(),
      }))
    )
      return
    if (isReleasedUpdate(ctx)) return
    ctx.session.applicationMessaging = {
      ...ctx.session.applicationMessaging,
      selectedApplicationId: applicationId,
      selectedAt: deps.now(),
      hasThreads: true,
    }
  } catch {
    console.error("[applicationMessageReply] thread_display_failed")
  }
}

async function handleSelectedThreadReply(
  ctx: MyContext,
  deps: ApplicationMessagingDependencies
) {
  const state = ctx.session.applicationMessaging
  const applicationId = state?.selectedApplicationId
  if (!applicationId || !state?.selectedAt) return

  if (deps.now() - state.selectedAt > REPLY_SELECTION_TTL_MS) {
    clearReplySelection(ctx)
    await replyOnce(ctx, BOT_TEXTS.APPLICATION_REPLY_EXPIRED, {
      reply_markup: new InlineKeyboard().text(
        APPLICATION_THREADS_BUTTON_TEXT,
        applicationThreadsCallback()
      ),
    })
    return
  }

  if (ctx.message?.text === APPLICATION_REPLY_CANCEL_TEXT) {
    clearReplySelection(ctx)
    await replyOnce(ctx, BOT_TEXTS.APPLICATION_REPLY_CANCELLED)
    return
  }

  const text = ctx.message?.text
  if (!text) return
  if (text.length > APPLICATION_MESSAGE_MAX_LENGTH) {
    await replyOnce(ctx, BOT_TEXTS.APPLICATION_REPLY_TOO_LONG, {
      reply_markup: getApplicationReplyPromptKeyboard(),
    })
    return
  }

  const result = await receiveReplyOnce(
    ctx,
    {
      ...getTelegramIdentity(ctx),
      telegramMessageId: ctx.message.message_id,
      applicationId,
      text,
    },
    deps
  )
  await showReplyResult(ctx, result, applicationId, true)
}

async function showApplicationThreads(
  ctx: MyContext,
  page: number,
  deps: ApplicationMessagingDependencies
) {
  if (isReleasedUpdate(ctx)) return
  let response: Awaited<ReturnType<typeof listApplicationMessageThreads>>
  try {
    response = await deps.listThreads({
      ...getTelegramIdentity(ctx),
      page,
    })
  } catch {
    console.error("[applicationMessageReply] thread_list_failed")
    await replyOnce(ctx, BOT_TEXTS.APPLICATION_THREADS_FAILED)
    return
  }
  if (isReleasedUpdate(ctx)) return
  try {
    ctx.session.applicationMessaging = {
      ...ctx.session.applicationMessaging,
      hasThreads: response.enabled && response.threads.length > 0,
      threadAvailabilityCheckedAt: deps.now(),
    }

    if (!response.enabled || response.threads.length === 0) {
      await replyOnce(ctx, BOT_TEXTS.APPLICATION_THREADS_EMPTY)
      return
    }

    const keyboard = new InlineKeyboard()
    for (const thread of response.threads) {
      keyboard
        .text(
          formatThreadLabel(thread),
          applicationReplyCallback(thread.applicationId)
        )
        .row()
    }
    if (page > 0) {
      keyboard.text("‹", applicationThreadsCallback(page - 1))
    }
    if (response.hasMore) {
      keyboard.text("›", applicationThreadsCallback(page + 1))
    }
    if (page > 0 || response.hasMore) keyboard.row()
    keyboard.text("Основное меню", applicationMainCallback())

    await replyOnce(ctx, BOT_TEXTS.APPLICATION_THREADS_TITLE, {
      reply_markup: keyboard,
    })
  } catch {
    console.error("[applicationMessageReply] thread_list_display_failed")
  }
}

async function showApplicantMainMenu(ctx: MyContext) {
  if (ctx.session.user) {
    await replyOnce(ctx, BOT_TEXTS.APPLICATION_WORK_MENU_HINT, {
      reply_markup: new InlineKeyboard().text(
        "Открыть основное меню",
        JSON.stringify({ command: BOT_COMMANDS.MENU })
      ),
    })
    return
  }
  await replyOnce(ctx, BOT_TEXTS.APPLICATION_MAIN_MENU, {
    reply_markup: new InlineKeyboard().text(
      APPLICATION_THREADS_BUTTON_TEXT,
      applicationThreadsCallback()
    ),
  })
}

async function refreshThreadAvailability(
  ctx: MyContext,
  deps: ApplicationMessagingDependencies
) {
  if (isReleasedUpdate(ctx)) return
  try {
    const response = await deps.listThreads({
      ...getTelegramIdentity(ctx),
      page: 0,
    })
    if (isReleasedUpdate(ctx)) return
    ctx.session.applicationMessaging = {
      ...ctx.session.applicationMessaging,
      hasThreads: response.enabled && response.threads.length > 0,
      threadAvailabilityCheckedAt: deps.now(),
    }
  } catch {
    if (process.env.API_DEBUG === "true") {
      console.error("[applicationMessageReply] availability_read_failed")
    }
  }
}

async function replyOnce(
  ctx: MyContext,
  text: string,
  options?: Parameters<MyContext["reply"]>[1]
): Promise<boolean> {
  if (isReleasedUpdate(ctx)) return false
  try {
    await ctx.reply(
      text,
      ctx.session.awaitingPasswordMenuReset ? undefined : options,
      getUpdateAbortSignal(ctx)
    )
    return !isReleasedUpdate(ctx)
  } catch {
    console.error("[applicationMessageReply] telegram_display_failed")
    return false
  }
}

export function clearReplySelection(ctx: MyContext) {
  if (!ctx.session.applicationMessaging) return
  delete ctx.session.applicationMessaging.selectedApplicationId
  delete ctx.session.applicationMessaging.selectedAt
}

function getTelegramIdentity(ctx: MyContext) {
  if (!ctx.chat || !ctx.from) {
    throw new Error("Telegram identity is unavailable")
  }
  return {
    privateChatId: String(ctx.chat.id),
    telegramUserId: String(ctx.from.id),
  }
}

function formatThreadLabel(thread: ApplicationMessageThread): string {
  const formLabel = FORM_TYPE_LABELS[thread.formType] || "Заявка"
  const date = new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Asia/Tbilisi",
  }).format(new Date(thread.createdAt))
  return `${formLabel} · ${date}`
}

export function formatApplicationThreadTranscript(
  thread: ApplicationMessageThread
): string[] {
  const applicantName = thread.applicantDisplayName?.trim() || "Заявитель"
  const entries: string[] = []
  if (thread.initialMessage?.trim()) {
    entries.push(
      formatTranscriptEntry(
        `${applicantName} · сообщение из заявки`,
        thread.initialMessage,
        thread.createdAt
      )
    )
  }
  for (const message of thread.messages || []) {
    const author =
      message.direction === "inbound"
        ? applicantName
        : `DOM — ${message.senderDisplayName?.trim() || "Команда DOM"}`
    entries.push(formatTranscriptEntry(author, message.text, message.createdAt))
  }
  return packTranscriptEntries(entries)
}

function formatTranscriptEntry(
  author: string,
  text: string,
  createdAt: string
): string {
  const date = new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Tbilisi",
  }).format(new Date(createdAt))
  return `${author} · ${date}\n\n${text.trim()}`
}

function packTranscriptEntries(entries: string[]): string[] {
  const chunks: string[] = []
  let current = ""
  for (const entry of entries) {
    const candidate = current
      ? `${current}${TRANSCRIPT_SEPARATOR}${entry}`
      : entry
    if (candidate.length <= TRANSCRIPT_CHUNK_LIMIT) {
      current = candidate
      continue
    }
    if (current) chunks.push(current)
    if (entry.length <= TRANSCRIPT_CHUNK_LIMIT) {
      current = entry
      continue
    }
    for (
      let offset = 0;
      offset < entry.length;
      offset += TRANSCRIPT_CHUNK_LIMIT
    ) {
      chunks.push(entry.slice(offset, offset + TRANSCRIPT_CHUNK_LIMIT))
    }
    current = ""
  }
  if (current) chunks.push(current)
  return chunks
}
