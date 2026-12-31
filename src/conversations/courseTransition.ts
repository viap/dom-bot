import { randomUUID } from "node:crypto"
import { linkedRestoreReceipt } from "@/api/common/courseResponse"
import { ROLES } from "@/common/enums/roles"
import { getTextOfData } from "@/common/utils/getTextOfData"
import { safeCourseExternal } from "@/api/common/courseOutcome"
import { getClientDetail } from "@/api/controllerPsychologists/clientEntry"
import { transitionCourse } from "@/api/common/transitionCourse"
import type {
  ClientDetail,
  CourseTarget,
  RequestDetail,
  TransitionAction,
  TransitionCommand,
  TransitionReceipt,
} from "@/common/dto/course.dto"
import { ACTION_BUTTON_TEXTS } from "@/common/enums/actionButtonTexts"
import type { MyContext } from "@/common/types/myContext"
import { trackCourseDetailMessage } from "@/common/utils/closeCourseDetailMessage"
import { getLocalDateString } from "@/common/utils/getLocalDateString"
import { ReplyMarkup } from "@/common/utils/replyMarkup"
import { createForm } from "@/components/Form/form"
import { FORM_BUTTON_ACTIONS } from "@/components/Form/enums/formButtonActions"
import { FORM_INPUT_TYPES } from "@/components/Form/enums/formInputTypes"
import { FORM_RESULT_STATUSES } from "@/components/Form/enums/formResultStatuses"
import { SUBMENU_TYPES } from "@/components/MenuBlock/enums/submenuTypes"
import {
  canReadCourseQueue,
  courseReadError,
  courseStatusLabel,
  idOrNull,
  readCurrentCourse,
  type CourseSelection,
} from "@/components/MenuBlock/submenus/courseQueue"
import type { Conversation } from "@grammyjs/conversations"
import {
  courseMenuResult,
  coursePrompt,
  isPersonalCourseActor,
  operatorText,
  pendingText,
  reportCourseWriteFailure,
} from "./coursePrompt"
import { CONVERSATION_NAMES } from "./enums/conversationNames"
import { MENU_ITEM_TYPES } from "@/components/MenuBlock/enums/menuItemTypes"
import type { ConversationResult } from "./types/conversationResult"
import type { BotConversation } from "./types/botConversation"

const stale = "Версия или состояние карточки изменились. Откройте её заново."
const denied = "Доступ к действию ограничен."
const repeat = {
  label: "Повторить подтверждённое действие",
  action: "repeat",
}

type TransitionOffer = {
  selection: CourseSelection
  command: TransitionCommand
  resume: boolean
  label: string
  name: string
  psychologist?: string
  requestDate?: string
}

export function courseTransitionOffer(
  ctx: MyContext,
  selection: CourseSelection,
  detail: ClientDetail | RequestDetail
): TransitionOffer | undefined {
  if (detail.caseCode !== undefined) return
  const hint = detail.resumeTransition
  // The API cannot supply the original archive comment or prove it was omitted.
  if (hint?.action === "archive") return
  const action =
    hint?.action ?? (detail.status === "archived" ? "restore" : "archive")
  if (!detail.allowedActions.includes(action)) return
  const request = "_id" in detail
  const date = request ? detail.createdAt : detail.therapyRequest?.createdAt
  return {
    selection,
    command: {
      action,
      expectedVersion: hint?.expectedVersion ?? detail.expectedVersion,
      ...(action === "restore" && "_id" in detail && detail.linkedRestore
        ? { targetOwner: detail.linkedRestore.targetOwner }
        : {}),
    },
    resume: Boolean(hint),
    label:
      action === "restore"
        ? hint
          ? "Продолжить восстановление"
          : "Восстановить"
        : request && !detail.clientEntryId
        ? "Закрыть до принятия"
        : "В архив",
    name: (request ? detail.name : detail.user.name).slice(0, 160),
    psychologist: (request
      ? detail.psychologist?.user?.name
      : ctx.session.psychologist?.user?.name
    )?.slice(0, 120),
    requestDate:
      date && Number.isFinite(Date.parse(date))
        ? getLocalDateString(date)
        : undefined,
  }
}

function targetFor(selection: CourseSelection): CourseTarget {
  return selection.scope === SUBMENU_TYPES.PSYCHOLOGIST_CLIENTS
    ? { entryId: selection.id }
    : { requestId: selection.id }
}

function matchesTarget(
  selection: CourseSelection,
  ids: Pick<
    TransitionReceipt,
    "clientEntryId" | "psychologistId" | "therapyRequestId"
  >
) {
  const target = targetFor(selection)
  return (
    idOrNull(ids.psychologistId) === selection.ownerId &&
    idOrNull(ids.clientEntryId) ===
      ("entryId" in target ? idOrNull(target.entryId) : selection.linkedId) &&
    idOrNull(ids.therapyRequestId) ===
      ("requestId" in target ? idOrNull(target.requestId) : selection.linkedId)
  )
}

function transitionState(
  offer: TransitionOffer,
  detail: ClientDetail | RequestDetail
) {
  if (
    detail.caseCode !== undefined ||
    !matchesTarget(offer.selection, detail) ||
    (!("_id" in detail) && idOrNull(detail.user._id) !== offer.selection.userId)
  )
    return { kind: "changed" } as const
  if (!detail.allowedActions.length) return { kind: "denied" } as const
  const { action, expectedVersion } = offer.command
  const hint = detail.resumeTransition
  const continuation =
    hint?.action === action && hint.expectedVersion === expectedVersion
  const displayed =
    detail.status === offer.selection.status &&
    detail.expectedVersion === expectedVersion &&
    detail.allowedActions.includes(action)
  const confirm = offer.resume ? continuation : !hint && displayed
  const atDestination =
    action === "archive"
      ? detail.status === "archived"
      : detail.status !== "archived"
  return {
    kind: "current",
    status: detail.status,
    confirm,
    repeat: continuation || (!hint && (displayed || atDestination)),
    continuation,
  } as const
}

function confirmationText(offer: TransitionOffer, clientName?: string) {
  const target = targetFor(offer.selection)
  const entryId =
    "entryId" in target ? target.entryId : offer.selection.linkedId
  const requestId =
    "requestId" in target ? target.requestId : offer.selection.linkedId
  const archive = offer.command.action === "archive"
  const consequence =
    entryId && requestId
      ? archive
        ? "Карточка клиента и принятая заявка вместе перейдут в архив."
        : "Карточка клиента и принятая заявка вернутся в рабочие списки."
      : entryId
      ? archive
        ? "В архив перейдёт только карточка клиента. Связанной заявки нет."
        : "Карточка клиента вернётся в список клиентов."
      : archive
      ? "В архив перейдёт только непринятая заявка."
      : "Непринятая заявка вернётся в список новых заявок."
  return [
    ReplyMarkup.escapeForParseModeV2(offer.label + "?"),
    getTextOfData("", {
      Заявка: "requestId" in target ? offer.name : undefined,
      Клиент: "entryId" in target ? offer.name : clientName,
      "Карточка клиента": entryId ?? undefined,
      "Номер заявки": requestId ?? undefined,
      "Дата заявки": offer.requestDate,
      Психолог: offer.psychologist,
    }),
    ReplyMarkup.escapeForParseModeV2(consequence),
  ].join(ReplyMarkup.doubleNewLine)
}

async function archiveComment(
  conversation: Conversation<MyContext>,
  initial: MyContext,
  text: string
) {
  const details = await initial.reply(text, ReplyMarkup.parseModeV2)
  await conversation.external(() => {
    trackCourseDetailMessage(initial, details.message_id)
  })
  const form = createForm(
    conversation,
    initial,
    [
      {
        name: "comment",
        alias: "комментарий",
        type: FORM_INPUT_TYPES.STRING,
        optional: true,
        onTextMessage: async (ctx) => {
          await ctx.deleteMessage().catch(() => undefined)
        },
      },
    ] as const,
    undefined,
    [
      [
        { text: ACTION_BUTTON_TEXTS.BACK, action: FORM_BUTTON_ACTIONS.REJECT },
        {
          text: ACTION_BUTTON_TEXTS.MAIN_MENU,
          action: FORM_BUTTON_ACTIONS.REJECT,
        },
      ],
      [{ text: "Пропустить", action: FORM_BUTTON_ACTIONS.NEXT }],
    ]
  )
  const result = await form.requestData()
  const ctx = form.currentContext
  const messageId = await conversation.external(
    () => ctx.session.courseDetailMessageId
  )
  if (messageId !== undefined) {
    await conversation.external(() => ctx.closeTrackedCourseDetail?.(messageId))
  }
  const comment = result.data.comment?.trim()
  const finished = result.status === FORM_RESULT_STATUSES.FINISHED
  const action = finished
    ? undefined
    : ctx.msg?.text === ACTION_BUTTON_TEXTS.MAIN_MENU
    ? "root"
    : "back"
  return { ctx, action, comment }
}

type DialogResult = {
  ctx: MyContext
  action?: string
  receipt?: TransitionReceipt
}

async function confirmTransition(
  conversation: Conversation<MyContext>,
  initial: MyContext,
  offer: TransitionOffer
): Promise<DialogResult> {
  if (offer.command.action === "restore" && "targetOwner" in offer.command)
    return confirmLinkedRestore(conversation, initial, offer)
  let ctx = initial
  const { selection } = offer
  const target = targetFor(selection)
  const actor = idOrNull(initial.session.user?._id)
  const authorize = (current: MyContext) =>
    actor !== null &&
    idOrNull(current.session.user?._id) === actor &&
    current.from?.id === initial.from?.id &&
    current.chat?.id === initial.chat?.id &&
    canReadCourseQueue(current, selection.scope) &&
    (selection.scope === SUBMENU_TYPES.ALL_THERAPY_REQUESTS ||
      idOrNull(current.session.psychologist?._id) === selection.ownerId)
  const readState = (current: MyContext) =>
    readCurrentCourse(conversation, current, selection, (detail) =>
      transitionState(offer, detail)
    )
  const verify = async (current: MyContext) => {
    if (!authorize(current)) return false
    const result = await readState(current)
    const state = result.kind === "success" ? result.value : undefined
    if (state?.kind === "current" && state.confirm) return true
    await current.reply(
      result.kind !== "success"
        ? courseReadError(result)
        : state?.kind === "denied"
        ? denied
        : stale
    )
    return false
  }
  const prompt = (
    text: string,
    buttons: Parameters<typeof coursePrompt>[3],
    markdown = false
  ) => coursePrompt(conversation, ctx, text, buttons, { authorize, markdown })
  if (!(await verify(ctx))) return { ctx }

  let clientName: string | undefined
  if (
    "requestId" in target &&
    selection.linkedId &&
    isPersonalCourseActor(ctx) &&
    idOrNull(ctx.session.psychologist?._id) === selection.ownerId
  ) {
    const entryId = selection.linkedId
    const linked = await safeCourseExternal(conversation, "read", async () => {
      const detail = await getClientDetail(ctx, entryId)
      return detail.caseCode === undefined &&
        matchesTarget(selection, detail) &&
        detail.allowedActions.includes(offer.command.action) &&
        (offer.resume
          ? detail.resumeTransition?.action === offer.command.action &&
            detail.resumeTransition.expectedVersion ===
              offer.command.expectedVersion
          : detail.expectedVersion === offer.command.expectedVersion &&
            !detail.resumeTransition)
        ? detail.user.name.slice(0, 160)
        : null
    })
    if (linked.kind !== "success" || linked.value === null) {
      await ctx.reply(
        linked.kind === "success" ? stale : courseReadError(linked)
      )
      return { ctx }
    }
    clientName = linked.value
  }

  const text = confirmationText(offer, clientName)
  let command = offer.command
  if (command.action === "archive") {
    for (;;) {
      const input = await archiveComment(conversation, ctx, text)
      ctx = input.ctx
      if (input.action) return { ctx, action: input.action }
      if (!(await verify(ctx))) return { ctx }
      if (input.comment && input.comment.length > 500) {
        await ctx.reply(
          "Комментарий слишком длинный. Сократите его и попробуйте снова."
        )
        continue
      }

      const status = input.comment
        ? "Комментарий добавлен."
        : "Комментарий пропущен."
      const confirmation = await prompt(
        text +
          ReplyMarkup.doubleNewLine +
          ReplyMarkup.escapeForParseModeV2(status),
        [{ label: "Завершить", action: "finishArchive" }],
        true
      )
      ctx = confirmation.ctx
      if (confirmation.action === "back") {
        if (!(await verify(ctx))) return { ctx }
        continue
      }
      if (confirmation.action !== "finishArchive")
        return { ctx, action: confirmation.action }
      if (!(await verify(ctx))) return { ctx }
      if (input.comment) command = { ...command, comment: input.comment }
      break
    }
  } else {
    const confirmation = await prompt(
      text,
      [{ label: "Подтвердить", action: "confirmTransition" }],
      true
    )
    ctx = confirmation.ctx
    if (confirmation.action !== "confirmTransition")
      return { ctx, action: confirmation.action }
    if (!(await verify(ctx))) return { ctx }
  }

  for (;;) {
    const outcome = await safeCourseExternal(
      conversation,
      "write",
      async () => {
        const receipt = await transitionCourse(ctx, target, command)
        if (!matchesTarget(selection, receipt))
          throw new Error("Unexpected course receipt")
        return receipt
      }
    )
    if (outcome.kind === "success") {
      const receipt = outcome.value
      await ctx.reply(
        getTextOfData("", {
          Статус: courseStatusLabel[receipt.status],
          "Состояние изменено": getLocalDateString(receipt.transitionedAt),
        }),
        ReplyMarkup.parseModeV2
      )
      await readState(ctx)
      return { ctx, receipt }
    }
    if (outcome.kind !== "unknownOutcome" && outcome.kind !== "pending") {
      await reportCourseWriteFailure(
        ctx,
        outcome,
        outcome.kind === "conflict" && outcome.code === "ACTIVE_COURSE"
          ? "У этого клиента уже открыт курс у психолога. Откройте список заново."
          : "Действие отклонено. Откройте список заново. Если состояние неясно, обратитесь к администратору."
      )
      return { ctx }
    }

    {
      const current = await readState(ctx)
      const state = current.kind === "success" ? current.value : undefined
      const busyMatches =
        outcome.kind === "pending" &&
        outcome.code === "OPENING_BUSY" &&
        outcome.read?.action === command.action &&
        idOrNull(outcome.read.requestId) ===
          ("requestId" in target
            ? idOrNull(target.requestId)
            : selection.linkedId)
      const mayRepeat =
        state?.kind === "current" &&
        (outcome.kind === "unknownOutcome"
          ? state.repeat
          : busyMatches && state.continuation)
      const status =
        state?.kind === "current"
          ? "Текущий статус: " + courseStatusLabel[state.status] + "."
          : current.kind !== "success"
          ? courseReadError(current)
          : state?.kind === "denied"
          ? denied
          : stale
      const choice = await prompt(
        [
          pendingText,
          status,
          mayRepeat
            ? ("entryId" in target ? "Клиент: " : "Заявка: ") + offer.name
            : "",
          mayRepeat && offer.requestDate
            ? "Дата заявки: " + offer.requestDate
            : "",
          operatorText,
        ]
          .filter(Boolean)
          .join("\n"),
        mayRepeat ? [repeat] : []
      )
      ctx = choice.ctx
      if (!mayRepeat || choice.action !== "repeat")
        return { ctx, action: choice.action === "root" ? "root" : undefined }
      if (!authorize(ctx)) return { ctx }
      const checked = await readState(ctx)
      if (
        checked.kind === "success" &&
        checked.value.kind === "current" &&
        (outcome.kind === "unknownOutcome"
          ? checked.value.repeat
          : checked.value.continuation)
      )
        continue
      await ctx.reply(
        checked.kind !== "success"
          ? courseReadError(checked)
          : checked.value.kind === "denied"
          ? denied
          : stale
      )
      return { ctx }
    }
  }
}

async function confirmLinkedRestore(
  conversation: Conversation<MyContext>,
  initial: MyContext,
  offer: TransitionOffer
): Promise<DialogResult> {
  if (offer.command.action !== "restore" || !("targetOwner" in offer.command))
    return { ctx: initial }
  const operationId = await conversation.external(() => randomUUID())
  const command = { ...offer.command, operationId }
  const revision = offer.selection.assignmentRevision
  if (typeof revision !== "number" || !Number.isSafeInteger(revision)) {
    await initial.reply(stale)
    return { ctx: initial }
  }
  const resultRevision = revision + (command.targetOwner ? 1 : 0)
  const target = targetFor(offer.selection)
  const actor = initial.session.user?._id
  const authorize = (ctx: MyContext) =>
    ctx.chat?.type === "private" &&
    !!ctx.session.token &&
    ctx.session.user?._id === actor &&
    ctx.session.user?.roles.includes(ROLES.ADMIN) === true &&
    ctx.chat.id === initial.chat?.id &&
    ctx.from?.id === initial.from?.id
  let ctx = initial
  const read = (current: MyContext) =>
    readCurrentCourse(conversation, current, offer.selection, (detail) => {
      if (!("_id" in detail) || detail._id !== offer.selection.id)
        return { kind: "changed" } as const
      if (detail.caseCode !== undefined) {
        // A reserved cross-record restore can temporarily expose a restricted
        // card. Only an explicitly repeated, already submitted operation may
        // resolve it; its original version, target and operation id stay intact.
        const owner = idOrNull(detail.psychologist?._id)
        return detail.caseCode === "REQUEST_LINK_INVALID" &&
          typeof revision === "number" &&
          ((detail.status === "archived" &&
            owner === offer.selection.ownerId &&
            detail.assignmentRevision === revision) ||
            (detail.status === "pending" &&
              owner === idOrNull(command.targetOwner) &&
              detail.assignmentRevision ===
                revision + (command.targetOwner ? 1 : 0)))
          ? ({ kind: "unresolved" } as const)
          : ({ kind: "changed" } as const)
      }
      if (detail.restoreReceipt) {
        try {
          const receipt = linkedRestoreReceipt(
            detail.restoreReceipt,
            target,
            command
          )
          if (
            receipt.assignmentRevision !== resultRevision ||
            detail.status !== receipt.status ||
            detail.expectedVersion !== receipt.expectedVersion ||
            detail.assignmentRevision !== receipt.assignmentRevision ||
            detail.psychologistId !== receipt.psychologistId ||
            detail.clientEntryId !== null
          )
            return { kind: "changed" } as const
          return { kind: "done", receipt } as const
        } catch {
          return { kind: "changed" } as const
        }
      }
      return detail.status === "archived" &&
        detail.expectedVersion === command.expectedVersion &&
        detail.allowedActions.includes("restore") &&
        detail.linkedRestore?.expectedVersion === command.expectedVersion &&
        detail.linkedRestore.targetOwner === command.targetOwner
        ? ({ kind: "offered" } as const)
        : ({ kind: "changed" } as const)
    })
  if (!authorize(ctx)) return { ctx }
  const initialRead = await read(ctx)
  if (initialRead.kind !== "success" || initialRead.value.kind !== "offered") {
    await ctx.reply(stale)
    return { ctx }
  }
  const destination = command.targetOwner
    ? "Заявка вернётся прежнему психологу. Начнётся новый срок назначения."
    : "Заявка вернётся без назначенного психолога."
  const answer = await coursePrompt(
    conversation,
    ctx,
    "Восстановить заявку «" + offer.name + "»?\n" + destination,
    [{ label: "Подтвердить", action: "confirmTransition" }],
    { authorize }
  )
  ctx = answer.ctx
  if (answer.action !== "confirmTransition")
    return { ctx, action: answer.action }
  if (!authorize(ctx)) return { ctx }
  const checked = await read(ctx)
  if (checked.kind !== "success" || checked.value.kind !== "offered") {
    await ctx.reply(stale)
    return { ctx }
  }
  for (;;) {
    const outcome = await safeCourseExternal(
      conversation,
      "write",
      async () => {
        const receipt = await transitionCourse(ctx, target, command)
        if (
          !("assignmentRevision" in receipt) ||
          receipt.assignmentRevision !== resultRevision
        )
          throw new Error("Unexpected restored assignment revision")
        return receipt
      }
    )
    if (outcome.kind === "success") {
      const receipt = outcome.value
      await ctx.reply("Заявка восстановлена.")
      return { ctx, receipt }
    }
    if (outcome.kind !== "unknownOutcome" && outcome.kind !== "pending") {
      await reportCourseWriteFailure(ctx, outcome, stale)
      return { ctx }
    }
    const state = await read(ctx)
    if (state.kind === "success" && state.value.kind === "done") {
      await ctx.reply("Заявка восстановлена.")
      return { ctx, receipt: state.value.receipt }
    }
    const mayRepeat =
      state.kind === "success" &&
      (state.value.kind === "offered" ||
        (outcome.kind === "unknownOutcome" &&
          state.value.kind === "unresolved"))
    const confirmation = await coursePrompt(
      conversation,
      ctx,
      pendingText + " " + (mayRepeat ? destination : stale),
      mayRepeat ? [repeat] : [],
      { authorize }
    )
    ctx = confirmation.ctx
    if (!mayRepeat || confirmation.action !== "repeat" || !authorize(ctx))
      return { ctx, action: confirmation.action }
    const current = await read(ctx)
    if (
      current.kind !== "success" ||
      (current.value.kind !== "offered" && current.value.kind !== "unresolved")
    ) {
      await ctx.reply(stale)
      return { ctx }
    }
  }
}

function dialog(name: CONVERSATION_NAMES, action: TransitionAction) {
  return {
    getName: () => name,
    getConversation:
      (offer?: TransitionOffer) =>
      async (
        conversation: Conversation<MyContext>,
        ctx: MyContext
      ): Promise<ConversationResult | undefined> => {
        if (offer?.command.action !== action) return
        const result = await confirmTransition(conversation, ctx, offer)
        if (result.action) return courseMenuResult(result.ctx, result.action)
        const status = result.receipt?.status
        if (!status || status === "archived")
          return { ctx: result.ctx, stepsBack: 2 }
        const goTo =
          offer.selection.scope === SUBMENU_TYPES.PSYCHOLOGIST_CLIENTS
            ? MENU_ITEM_TYPES.CLIENTS_LIST
            : offer.selection.scope ===
              SUBMENU_TYPES.PSYCHOLOGIST_THERAPY_REQUESTS
            ? status === "accepted"
              ? MENU_ITEM_TYPES.THERAPY_REQUESTS_ACCEPTED
              : MENU_ITEM_TYPES.THERAPY_REQUESTS_NEW
            : status === "accepted"
            ? MENU_ITEM_TYPES.ALL_THERAPY_REQUESTS_ACCEPTED
            : MENU_ITEM_TYPES.ALL_THERAPY_REQUESTS_NEW
        return { ctx: result.ctx, goTo, goToFromTheTop: true }
      },
  } satisfies BotConversation
}

export const courseArchiveDialog = dialog(
  CONVERSATION_NAMES.COURSE_ARCHIVE,
  "archive"
)
export const courseRestoreDialog = dialog(
  CONVERSATION_NAMES.COURSE_RESTORE,
  "restore"
)
