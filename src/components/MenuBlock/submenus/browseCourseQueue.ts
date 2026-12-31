import { distinctCourseLabels } from "@/common/utils/courseSelectionLabel"
import { getLocalTimeString } from "@/common/utils/getLocalTimeString"
import { safeCourseExternal } from "@/api/common/courseOutcome"
import {
  getClientSessionHistory,
  getTherapySession,
} from "@/api/controllerTherapySessions/getTherapySessions"
import { oneDayInMilliseconds } from "@/common/consts/oneDayInMilliseconds"
import type { RequestQueueFilter } from "@/common/dto/course.dto"
import { getTextOfTherapySession } from "@/common/texts/getTextOfTherapySession"
import type { MyContext } from "@/common/types/myContext"
import { getLocalDateString } from "@/common/utils/getLocalDateString"
import { ReplyMarkup } from "@/common/utils/replyMarkup"
import { CONVERSATION_NAMES as CONVERSATION } from "@/conversations/enums/conversationNames"
import type { NewCourseSessionTarget } from "@/conversations/therapySessions/add"
import type { Conversation } from "@grammyjs/conversations"
import { SUBMENU_TYPES } from "../enums/submenuTypes"
import type {
  MenuBlockItemsProps,
  PartialMenuBlockItemsProps,
} from "../types/menuBlockItemsProps"
import { courseCard, courseHistory, lastSessionDefaults } from "./courseCard"
import {
  canReadCourseQueue,
  courseReadError,
  idOrNull,
  isCourseQueue,
  loadCourseQueue,
  readSelectedCourse,
  type CourseSelection,
} from "./courseQueue"

type CourseMenu = {
  items: PartialMenuBlockItemsProps[]
  content?: string
  separateRequest?: string
  contentLink?: MenuBlockItemsProps["contentLink"]
  retainedContent?: true | string
}
const escape = ReplyMarkup.escapeForParseModeV2
const message = (text: string): CourseMenu => ({
  items: [],
  content: escape(text),
})

export function courseCardMenuItem(
  name: string,
  target: CourseSelection | null
): PartialMenuBlockItemsProps {
  return {
    ...(target && { key: target.id }),
    name,
    privateContent: true,
    submenu: SUBMENU_TYPES.COURSE_CARD,
    options: { columns: 1, withSearch: false },
    props: [target],
  }
}

export async function loadCourseMenu(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  parent: MenuBlockItemsProps,
  submenu: SUBMENU_TYPES,
  headerLength: number
): Promise<CourseMenu> {
  if (isCourseQueue(submenu)) {
    if (!canReadCourseQueue(ctx, submenu))
      return message("Доступ к разделу ограничен.")
    const filter = (parent.props?.[0] ?? {}) as RequestQueueFilter
    const result = await loadCourseQueue(conversation, ctx, submenu, filter)
    if (result.kind !== "success") return message(courseReadError(result, true))
    if (!result.value.length) return message("Список пуст.")
    return {
      items: result.value.map(({ label, name, target }) => ({
        ...courseCardMenuItem(target ? label : label + " · недоступна", target),
        searchText: name,
      })),
    }
  }

  const [selection, sessionOrHistoryIndex] = parent.props as [
    CourseSelection | null,
    string | number | undefined
  ]
  if (!selection)
    return message("Карточка недоступна. Требуется проверка администратором.")
  if (submenu === SUBMENU_TYPES.COURSE_SESSIONS)
    return loadClientSessions(conversation, ctx, selection)
  if (
    submenu === SUBMENU_TYPES.COURSE_SESSION &&
    typeof sessionOrHistoryIndex === "string"
  )
    return loadCourseSession(
      conversation,
      ctx,
      selection,
      sessionOrHistoryIndex
    )

  if (submenu === SUBMENU_TYPES.COURSE_HISTORY) {
    const result = await readSelectedCourse(
      conversation,
      ctx,
      selection,
      (detail) => courseHistory(detail).map(({ label }) => label)
    )
    if ("message" in result) return message(result.message)
    const history = result.value
    if (!history.length) return message("История архива пуста.")
    return {
      items: history.map((label, index) => ({
        name: label,
        submenu: SUBMENU_TYPES.COURSE_HISTORY_EVENT,
        privateContent: true,
        options: { columns: 1, withSearch: false },
        props: [selection, index, label],
      })),
    }
  }
  if (submenu === SUBMENU_TYPES.COURSE_HISTORY_EVENT) {
    const result = await readSelectedCourse(
      conversation,
      ctx,
      selection,
      (detail) => {
        const event =
          typeof sessionOrHistoryIndex === "number"
            ? courseHistory(detail)[sessionOrHistoryIndex]
            : undefined
        return event?.label === parent.props?.[2] ? event : undefined
      }
    )
    if ("message" in result) return message(result.message)
    const event = result.value
    if (!event)
      return {
        ...message("История изменилась. Откройте её заново."),
        retainedContent: true,
      }
    return {
      items: [],
      content: event.text,
      retainedContent: event.retainedContent,
    }
  }

  const current = await readSelectedCourse(
    conversation,
    ctx,
    selection,
    (detail) => courseCard(ctx, selection, detail, headerLength)
  )
  if ("message" in current) return message(current.message)
  const {
    items,
    text,
    transition,
    historyCount,
    separateRequest,
    sessionTarget,
    retainedContent,
    contentLink,
  } = current.value

  const actorId = ctx.session.user?._id
  const cardItems = items.map((item): PartialMenuBlockItemsProps => {
    if (item.submenu === SUBMENU_TYPES.PSYCHOLOGIST_CLIENT_THERAPY_SESSIONS)
      return {
        ...item,
        submenu: SUBMENU_TYPES.COURSE_SESSIONS,
        options: { columns: 2, withSearch: false },
        privateContent: true,
        props: [selection],
      }
    const guard = async (latest: MyContext) => {
      if (selection.management && latest.session.user?._id !== actorId) {
        await latest.reply("Доступ к карточке ограничен.")
        return false
      }
      const reread = await readSelectedCourse(
        conversation,
        latest,
        selection,
        (detail) =>
          courseCard(latest, selection, detail, headerLength).items.some(
            (action) => action.conversation === item.conversation
          )
      )
      if ("value" in reread && reread.value) return true
      await latest.reply(
        "message" in reread ? reread.message : "Действие больше не доступно."
      )
      return false
    }
    if (
      item.conversation === CONVERSATION.THERAPY_SESSION_ADD &&
      sessionTarget
    ) {
      return {
        ...item,
        privateContent: true,
        props: sessionForm(conversation, selection, sessionTarget, guard),
      }
    }
    return {
      ...item,
      privateContent: true,
      props: [...(item.props ?? []), guard],
    }
  })
  const transitionItem: PartialMenuBlockItemsProps | undefined = transition && {
    name: transition.label,
    conversation:
      transition.command.action === "archive"
        ? CONVERSATION.COURSE_ARCHIVE
        : CONVERSATION.COURSE_RESTORE,
    privateContent: true,
    props: [transition],
  }
  if (transitionItem && transition?.command.action === "restore")
    cardItems.push(transitionItem)
  if (historyCount)
    cardItems.push({
      name: "История архива",
      submenu: SUBMENU_TYPES.COURSE_HISTORY,
      singleMessage: true,
      props: [selection],
    })
  if (transitionItem && transition?.command.action === "archive")
    cardItems.push(transitionItem)
  return {
    content: text,
    separateRequest,
    contentLink,
    items: cardItems,
    retainedContent,
  }
}

function canReadClientSessions(ctx: MyContext, selection: CourseSelection) {
  return (
    selection.scope === SUBMENU_TYPES.PSYCHOLOGIST_CLIENTS &&
    !!selection.ownerId &&
    idOrNull(ctx.session.psychologist?._id) === selection.ownerId &&
    canReadCourseQueue(ctx, selection.scope)
  )
}

async function loadClientSessions(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  selection: CourseSelection
): Promise<CourseMenu> {
  const { userId } = selection
  if (!userId || !canReadClientSessions(ctx, selection))
    return message("Доступ к сессиям ограничен.")
  const result = await safeCourseExternal(conversation, "read", () =>
    getClientSessionHistory(ctx, userId)
  )
  if (result.kind !== "success") return message(courseReadError(result))
  const sessions = result.value
  if (!sessions.length)
    return {
      ...message("У клиента пока нет сессий."),
      retainedContent: true,
    }
  const newestFirst = [...sessions].sort(
    (a, b) => (b.dateTime ?? -Infinity) - (a.dateTime ?? -Infinity)
  )
  const labels = distinctCourseLabels(
    newestFirst.map((row) => {
      const date = new Date(row.dateTime ?? NaN)
      if (!Number.isFinite(date.getTime()))
        return { id: row._id, label: "Сессия без даты" }
      const timestamp = date.toISOString()
      const label = "Сессия от " + getLocalDateString(timestamp)
      return {
        id: row._id,
        label,
        detailedLabel: label + " в " + getLocalTimeString(timestamp),
      }
    })
  )
  return {
    retainedContent: true,
    items: newestFirst.map((row, index) => ({
      key: row._id,
      name: labels[index],
      submenu: SUBMENU_TYPES.COURSE_SESSION,
      privateContent: true,
      options: { columns: 1, withSearch: false },
      props: [selection, row._id],
    })),
  }
}

function sessionForm(
  conversation: Conversation<MyContext>,
  selection: CourseSelection,
  target: NewCourseSessionTarget,
  guard: (ctx: MyContext) => Promise<boolean>
) {
  const defaults = async (ctx: MyContext) => {
    if (!(await guard(ctx))) return
    const result = await safeCourseExternal(conversation, "read", () =>
      lastSessionDefaults(ctx, target.clientId)
    )
    if (result.kind === "success") return result.value
    await ctx.reply(courseReadError(result))
  }
  const personHours = async (ctx: MyContext) => {
    const result = await readSelectedCourse(
      conversation,
      ctx,
      selection,
      (detail) =>
        !("_id" in detail) &&
        detail.caseCode === undefined &&
        detail.status === "active" &&
        !detail.resumeTransition
          ? detail.personHours
          : null
    )
    if ("value" in result && result.value !== null) return result.value
    await ctx.reply(
      "message" in result ? result.message : "Действие больше не доступно."
    )
  }
  return [target, defaults, personHours]
}

async function loadCourseSession(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  selection: CourseSelection,
  sessionId: string
): Promise<CourseMenu> {
  if (!selection.userId || !canReadClientSessions(ctx, selection))
    return message("Доступ к сессиям ограничен.")
  const checkSession = async (current: MyContext) => {
    const result = await readSelectedCourse(
      conversation,
      current,
      selection,
      (detail) =>
        !("_id" in detail) &&
        detail.caseCode === undefined &&
        detail.sessions.some(({ _id }) => _id === sessionId)
    )
    if ("message" in result) return result.message
    if (!result.value) return "Сессия недоступна в этой карточке."
  }
  const result = await safeCourseExternal(conversation, "read", async () => {
    const session = await getTherapySession(ctx, sessionId)
    if (
      !session ||
      idOrNull(session._id) !== idOrNull(sessionId) ||
      idOrNull(session.client?._id) !== selection.userId ||
      idOrNull(session.psychologist?._id) !== selection.ownerId
    )
      return null
    const { _id, createdAt, dateTime, descr, duration, price, commission } =
      session
    const inSelectedCourse =
      session.clientEntryId != null
        ? idOrNull(session.clientEntryId) === idOrNull(selection.id)
        : !!selection.linkedId &&
          idOrNull(session.therapyRequest?._id) === selection.linkedId
    return {
      session: { _id, createdAt, dateTime, descr, duration, price, commission },
      inSelectedCourse,
    }
  })
  if (result.kind !== "success" || !result.value)
    return message("Сессия недоступна.")
  const { session, inSelectedCourse } = result.value
  const date = new Date(session.dateTime ?? NaN)
  const deleteLabel = Number.isFinite(date.getTime())
    ? "Удалить сессию от " + getLocalDateString(date.toISOString())
    : "Удалить сессию"
  const recent =
    (await conversation.now()) - Date.parse(session.createdAt) <
    7 * oneDayInMilliseconds
  const canDelete = recent && inSelectedCourse && !(await checkSession(ctx))
  return {
    content: getTextOfTherapySession(session),
    items: canDelete
      ? [
          {
            name: deleteLabel,
            conversation: CONVERSATION.THERAPY_SESSION_DELETE,
            privateContent: true,
            props: [
              session,
              async (current: MyContext) => {
                const unavailable = await checkSession(current)
                if (!unavailable) return true
                await current.reply(unavailable)
                return false
              },
            ],
          },
        ]
      : [],
  }
}
