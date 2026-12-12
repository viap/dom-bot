import { GrammyError, type Api } from "grammy"
import type { MyContext } from "@/common/types/myContext"
import type { CourseDetailCleanup } from "@/common/types/sessionData"
import { ReplyMarkup } from "@/common/utils/replyMarkup"

const cleanupTimeoutMs = 3000
const maxCleanupAttempts = 3
const retryDelayMs = 5000

function cleanupSignal() {
  // grammY's Node types name its polyfill, but the client only uses the
  // standard aborted and abort-event interfaces when bridging the signal.
  return AbortSignal.timeout(cleanupTimeoutMs) as unknown as NonNullable<
    Parameters<Api["deleteMessage"]>[2]
  >
}

function rememberCleanup(ctx: MyContext, retry: CourseDetailCleanup) {
  const unresolved = ctx.session.courseDetailCleanup ?? []
  ctx.session.courseDetailCleanup = [
    ...unresolved.filter(({ messageId }) => messageId !== retry.messageId),
    retry,
  ]
}

export function trackCourseDetailMessage(
  ctx: MyContext,
  messageId: number,
  retainedContent?: true | string
) {
  const previous = ctx.session.courseDetailMessageId
  if (
    previous !== undefined &&
    previous !== messageId &&
    ctx.session.courseDetailRetainedContent !== true
  ) {
    rememberCleanup(ctx, {
      messageId: previous,
      status: "retry",
      attempts: 0,
      retryAt: 0,
    })
  }
  ctx.session.courseDetailMessageId = messageId
  if (retainedContent === undefined)
    delete ctx.session.courseDetailRetainedContent
  else ctx.session.courseDetailRetainedContent = retainedContent
}

type CleanupResult =
  | { status: "closed" | "restricted" }
  | { status: "retry"; delayMs: number }

async function telegramCleanup(
  method: "delete" | "edit",
  request: () => Promise<unknown>
): Promise<CleanupResult> {
  try {
    if (await request()) return { status: "closed" }
  } catch (error) {
    if (error instanceof GrammyError) {
      const reason = error.description.toLowerCase()
      if (error.error_code === 400) {
        if (
          (method === "delete" &&
            reason === "bad request: message to delete not found") ||
          (method === "edit" &&
            /^bad request: message is not modified(?::|$)/.test(reason))
        )
          return { status: "closed" }
        if (
          /^bad request: message can't be (?:deleted(?: for everyone)?|edited)$/.test(
            reason
          )
        )
          return { status: "restricted" }
      }
      if (error.error_code === 403) return { status: "restricted" }
      const seconds = error.parameters.retry_after
      if (error.error_code === 429 && seconds && Number.isFinite(seconds))
        return {
          status: "retry",
          delayMs: Math.max(retryDelayMs, seconds * 1000),
        }
    }
  }
  return { status: "retry", delayMs: retryDelayMs }
}

async function sanitize(
  api: Api,
  chatId: number,
  messageId: number,
  summary?: string
): Promise<CleanupResult> {
  const edit = (text: string, markdown = false) =>
    telegramCleanup("edit", () =>
      api.editMessageText(
        chatId,
        messageId,
        text,
        {
          ...(markdown ? ReplyMarkup.parseModeV2 : {}),
          reply_markup: { inline_keyboard: [] },
        },
        cleanupSignal()
      )
    )
  const summaryResult = summary ? await edit(summary, true) : undefined
  if (summaryResult?.status === "closed") return summaryResult

  const deleted = await telegramCleanup("delete", () =>
    api.deleteMessage(chatId, messageId, cleanupSignal())
  )
  if (deleted.status === "closed") return deleted
  const edited = await edit("Карточка закрыта.")
  if (edited.status === "closed") return edited
  if (deleted.status === "restricted" && edited.status === "restricted")
    return { status: "restricted" }
  return {
    status: "retry",
    delayMs: Math.max(
      deleted.status === "retry" ? deleted.delayMs : 0,
      edited.status === "retry" ? edited.delayMs : 0
    ),
  }
}

function recordResult(
  ctx: MyContext,
  messageId: number,
  attempts: number,
  result: CleanupResult
) {
  if (result.status === "closed") {
    const remaining = ctx.session.courseDetailCleanup?.filter(
      (item) => item.messageId !== messageId
    )
    if (remaining?.length) ctx.session.courseDetailCleanup = remaining
    else delete ctx.session.courseDetailCleanup
    return
  }
  if (result.status === "retry" && attempts < maxCleanupAttempts) {
    rememberCleanup(ctx, {
      messageId,
      status: "retry",
      attempts,
      retryAt: Date.now() + result.delayMs,
    })
    return
  }
  rememberCleanup(ctx, {
    messageId,
    status: result.status === "restricted" ? "restricted" : "exhausted",
    attempts,
  })
}

export async function closeCourseDetailMessage(
  ctx: MyContext,
  api: Api,
  messageId: number,
  retainedContent?: true | string
) {
  if (
    ctx.chat?.type !== "private" ||
    ctx.session.courseDetailMessageId !== messageId
  )
    return
  if (retainedContent !== true) {
    const result = await sanitize(api, ctx.chat.id, messageId, retainedContent)
    recordResult(ctx, messageId, 1, result)
  }
  delete ctx.session.courseDetailMessageId
  delete ctx.session.courseDetailRetainedContent
}

export async function retryCourseDetailCleanup(ctx: MyContext) {
  if (ctx.chat?.type !== "private") return
  const now = Date.now()
  const next = ctx.session.courseDetailCleanup?.find(
    (item) => item.status === "retry" && item.retryAt <= now
  )
  if (!next) return
  // Pending entries carry only message IDs. Always use the neutral edit on
  // retry, including when access has changed since the original display.
  const result = await sanitize(ctx.api, ctx.chat.id, next.messageId)
  recordResult(ctx, next.messageId, next.attempts + 1, result)
}
