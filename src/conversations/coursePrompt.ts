import type { Conversation } from "@grammyjs/conversations"
import {
  safeCourseExternal,
  type OpeningReadHint,
  type CourseFailure,
} from "@/api/common/courseOutcome"
import { readOpeningBusy } from "@/api/controllerTherapyRequests/readOpeningBusy"
import { ROLES } from "@/common/enums/roles"
import type { MyContext } from "@/common/types/myContext"
import { ReplyMarkup } from "@/common/utils/replyMarkup"
import MenuBlock from "@/components/MenuBlock/menuBlock"
import { MENU_ITEM_TYPES } from "@/components/MenuBlock/enums/menuItemTypes"
import type { ConversationResult } from "@/conversations/types/conversationResult"

export type CourseSubmitGuard = (ctx: MyContext) => Promise<boolean>

export async function reportCourseWriteFailure(
  ctx: MyContext,
  failure: CourseFailure,
  fallback: string
) {
  switch (failure.kind) {
    case "unknownOutcome":
    case "pending":
      await ctx.reply(
        "Результат действия не подтверждён. Откройте нужный раздел заново."
      )
      return
    case "forbidden":
    case "unauthorized":
      await ctx.reply("Доступ к карточке ограничен.")
      return
    case "notFound":
      await ctx.reply("Карточка не найдена. Откройте список заново.")
      return
    case "conflict":
      if (
        failure.code === "VERSION_STALE" ||
        failure.code === "ASSIGNMENT_STALE" ||
        failure.code === "ASSIGNMENT_SELECTION_REQUIRED" ||
        failure.code === "CHOICE_STALE" ||
        failure.code === "handoff_changed" ||
        failure.code === "handoff_selection_required" ||
        failure.code === "handoff_busy"
      ) {
        await ctx.reply("Версия карточки изменилась. Откройте её заново.")
        return
      }
      if (failure.code === "COURSE_ARCHIVED") {
        await ctx.reply("Курс перемещён в архив. Откройте список заново.")
        return
      }
      break
  }
  await ctx.reply(fallback)
}

export const pendingText = "Пока не удалось подтвердить результат операции."
export const operatorText =
  "Если результат остаётся неясным, обратитесь к администратору."
export const unavailable = "Карточка недоступна. Откройте список заново."

export function isPersonalCourseActor(ctx: MyContext) {
  return (
    ctx.chat?.type === "private" &&
    !!ctx.session.token &&
    !!ctx.session.user?._id &&
    ctx.session.user.roles.includes(ROLES.PSYCHOLOGIST) &&
    !!ctx.session.psychologist?._id
  )
}

export async function coursePrompt(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  text: string,
  buttons: readonly {
    label: string
    action: string
    searchText?: string
  }[],
  options?: {
    authorize?: (ctx: MyContext) => boolean
    markdown?: boolean
    search?: boolean
  }
) {
  const user = ctx.session.user?._id
  const owner = ctx.session.psychologist?._id
  const menu = new MenuBlock(conversation, ctx, {
    name: "",
    roles: ctx.session.user?.roles,
    content: options?.markdown ? text : ReplyMarkup.escapeForParseModeV2(text),
    privateContent: true,
    options: {
      withSearch: !!options?.search,
      columns: options?.search ? 2 : 1,
    },
    items: buttons.map((button) => ({
      key: button.action,
      name: button.label,
      searchText: button.searchText,
    })),
  })
  return menu.choose(
    (current) =>
      !!user &&
      current.session.user?._id === user &&
      (options?.authorize
        ? options.authorize(current)
        : isPersonalCourseActor(current) &&
          current.session.psychologist?._id === owner)
  )
}

export function courseMenuResult(
  ctx: MyContext,
  action?: string
): ConversationResult {
  return action === "root"
    ? { ctx, goTo: MENU_ITEM_TYPES.MAIN, goToFromTheTop: true }
    : { ctx }
}

export const resume = {
  label: "Продолжить принятие",
  action: "resume",
}

// A competing opening can name a different request or a different action.
// Report only the authorized state. An acceptance can continue only when the
// hint and detail establish the original pending request.
export async function busyScreen(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  hint: OpeningReadHint | undefined,
  refreshOriginal: (current: MyContext) => Promise<string>,
  original: { requestId: string } | { operationId: string }
) {
  const originalRequestId =
    "requestId" in original ? original.requestId : undefined
  const reference =
    "operationId" in original
      ? " Номер формы: " + original.operationId + "."
      : ""
  let description = pendingText
  let canResume = false
  if (hint) {
    const result = await safeCourseExternal(conversation, "read", () =>
      readOpeningBusy(ctx, hint)
    )
    if (result.kind === "success") {
      const state = result.value
      const original =
        originalRequestId !== undefined &&
        "requestId" in state &&
        state.requestId.toLowerCase() === originalRequestId.toLowerCase()
      canResume = original && state.kind === "acceptancePending"
      if (canResume) description = "Принятие заявки не завершено."
      else if (original && state.kind === "accepted")
        description = "Заявка отображается как принятая."
    } else description = unavailable
  } else {
    description = await refreshOriginal(ctx)
  }
  return coursePrompt(
    conversation,
    ctx,
    description + " " + operatorText + reference,
    canResume ? [resume] : []
  )
}
