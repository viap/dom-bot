import {
  courseSelectionLabel,
  distinctCourseLabels,
} from "@/common/utils/courseSelectionLabel"
import {
  safeCourseExternal,
  type CourseFailure,
} from "@/api/common/courseOutcome"
import {
  isCourseId,
  isCourseVersion,
  isRequestManagement,
} from "@/api/common/courseResponse"
import { getClientDetail } from "@/api/controllerPsychologists/clientEntry"
import { getPsychologistClients } from "@/api/controllerPsychologists/getPsychologistClients"
import { getAllTherapyRequests } from "@/api/controllerTherapyRequests/getAllTherapyRequests"
import { getPsychologistTherapyRequests } from "@/api/controllerTherapyRequests/getPsychologistTherapyRequests"
import { getTherapyRequest } from "@/api/controllerTherapyRequests/getTherapyRequest"
import {
  getLinkedTherapyRequest,
  isHandoffSelection,
} from "@/api/controllerTherapyRequests/linkedTherapyRequest"
import { isAssignmentRevision } from "@/api/controllerTherapyRequests/assignmentSelection"
import type {
  HandoffSelection,
  RequestManagement,
} from "@/common/dto/therapyRequest.dto"
import { currentUserAlias } from "@/common/consts/currentUserAlias"
import type {
  ClientDetail,
  RequestDetail,
  RequestQueueFilter,
} from "@/common/dto/course.dto"
import { ROLES } from "@/common/enums/roles"
import type { MyContext } from "@/common/types/myContext"
import { getLocalTimeString } from "@/common/utils/getLocalTimeString"
import { getLocalDateString } from "@/common/utils/getLocalDateString"
import { isPersonalCourseActor } from "@/conversations/coursePrompt"
import type { Conversation } from "@grammyjs/conversations"
import { SUBMENU_TYPES } from "../enums/submenuTypes"

export type CourseQueueScope =
  | SUBMENU_TYPES.PSYCHOLOGIST_CLIENTS
  | SUBMENU_TYPES.PSYCHOLOGIST_THERAPY_REQUESTS
  | SUBMENU_TYPES.ALL_THERAPY_REQUESTS

export type CourseSelection = {
  scope: CourseQueueScope
  id: string
  ownerId: string | null
  linkedId: string | null
  userId: string | null
  status: ClientDetail["status"] | RequestDetail["status"]
  version?: string
  caseCode?: string
  requestActionDate?: string
  assignmentRevision?: number | null
  handoff?: HandoffSelection
  management?: RequestManagement
}

export const idOrNull = (id: unknown) =>
  isCourseId(id) ? id.toLowerCase() : null

export function isCourseQueue(
  value?: SUBMENU_TYPES
): value is CourseQueueScope {
  return (
    value === SUBMENU_TYPES.PSYCHOLOGIST_CLIENTS ||
    value === SUBMENU_TYPES.PSYCHOLOGIST_THERAPY_REQUESTS ||
    value === SUBMENU_TYPES.ALL_THERAPY_REQUESTS
  )
}

export function canReadCourseQueue(ctx: MyContext, scope: CourseQueueScope) {
  if (scope !== SUBMENU_TYPES.ALL_THERAPY_REQUESTS)
    return isPersonalCourseActor(ctx)
  const user = ctx.session.user
  return (
    ctx.chat?.type === "private" &&
    !!ctx.session.token &&
    !!user?._id &&
    (user.roles.includes(ROLES.ADMIN) || user.roles.includes(ROLES.EDITOR))
  )
}

export const requestName = (value: unknown, fallback = "Без имени") =>
  typeof value === "string" && value.trim() ? value : fallback

const labelText = (text: string) =>
  Array.from(text.replace(/\s+/g, " ").trim()).slice(0, 42).join("")
const dateText = (date?: string | null) =>
  date && Number.isFinite(Date.parse(date))
    ? getLocalDateString(date)
    : undefined

function getRequestActionDates(
  rows: readonly {
    id: unknown
    name: string
    createdAt?: string | null
    status?: string
  }[]
) {
  const byDate = new Map<string, { id: string; name: string; time: string }[]>()
  for (const row of rows) {
    const id = idOrNull(row.id)
    const date = dateText(row.createdAt)
    if (!id || !date || !row.createdAt || row.status !== "pending") continue
    const entries = byDate.get(date) ?? []
    entries.push({
      id,
      name: labelText(row.name),
      time: getLocalTimeString(row.createdAt),
    })
    byDate.set(date, entries)
  }

  const dates = new Map<string, string>()
  for (const [date, entries] of byDate) {
    if (entries.length === 1) {
      dates.set(entries[0].id, date)
      continue
    }
    const labels = distinctCourseLabels(
      entries.map((entry) => ({
        id: entry.id,
        label: date + " · " + entry.name,
        detailedLabel: date + " в " + entry.time + " · " + entry.name,
      }))
    )
    entries.forEach(({ id }, index) => dates.set(id, labels[index]))
  }
  return dates
}

export async function loadCourseQueue(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  scope: CourseQueueScope,
  filter: RequestQueueFilter
) {
  return safeCourseExternal(conversation, "read", async () => {
    const clients = scope === SUBMENU_TYPES.PSYCHOLOGIST_CLIENTS
    const ownerId = idOrNull(ctx.session.psychologist?._id)
    const rows = clients
      ? (await getPsychologistClients(ctx, currentUserAlias, filter)).map(
          (row) => ({
            name: row.user.name,
            createdAt: row.therapyRequest?.createdAt,
            origin: row.therapyRequest
              ? "заявка " +
                (dateText(row.therapyRequest.createdAt) ?? "без даты")
              : "ручная карточка",
            id: row.clientEntryId,
            ownerId,
            linkedId: idOrNull(row.therapyRequest?._id),
            userId: idOrNull(row.user._id),
            status: row.status,
            version: row.expectedVersion,
            handoff: undefined,
            management: undefined,
            assignmentRevision: undefined,
            caseCode:
              row.caseCode ??
              (row.acceptancePending ? "ACCEPTANCE_PENDING" : undefined),
          })
        )
      : (
          await (scope === SUBMENU_TYPES.ALL_THERAPY_REQUESTS
            ? getAllTherapyRequests(ctx, filter)
            : getPsychologistTherapyRequests(ctx, filter))
        ).map((row) => ({
          name: requestName(row.name),
          createdAt: row.createdAt,
          origin: "заявка " + (dateText(row.createdAt) ?? "без даты"),
          id: row._id,
          ownerId: idOrNull(
            row.handoffSelection?.owner ?? row.psychologist?._id
          ),
          linkedId: idOrNull(row.clientEntryId),
          userId: null,
          status: row.status,
          version: row.expectedVersion,
          assignmentRevision: row.assignmentRevision,
          management:
            scope === SUBMENU_TYPES.ALL_THERAPY_REQUESTS &&
            isRequestManagement(row.management)
              ? row.management
              : undefined,
          handoff: isHandoffSelection(row.handoffSelection)
            ? row.handoffSelection
            : undefined,
          caseCode:
            row.caseCode ??
            (row.acceptancePending ? "ACCEPTANCE_PENDING" : undefined),
        }))
    if (filter.status !== "archived") rows.reverse()
    const requestActionDates =
      scope === SUBMENU_TYPES.PSYCHOLOGIST_THERAPY_REQUESTS &&
      filter.accepted === false &&
      filter.status !== "archived"
        ? getRequestActionDates(rows)
        : undefined
    const baseLabels = rows.map((row) =>
      clients && filter.status !== "archived"
        ? courseSelectionLabel(labelText(row.name))
        : labelText(row.name).toLowerCase().endsWith(row.origin.toLowerCase())
        ? labelText(row.name)
        : labelText(row.name) + " · " + row.origin
    )
    const labels = distinctCourseLabels(
      rows.map((row, index) => {
        const label = baseLabels[index]
        const time =
          dateText(row.createdAt) && row.createdAt
            ? getLocalTimeString(row.createdAt)
            : undefined
        return {
          id: idOrNull(row.id),
          label,
          detailedLabel: time ? label + " в " + time : undefined,
        }
      })
    )
    const idCounts = new Map<string, number>()
    for (const row of rows) {
      const id = idOrNull(row.id)
      if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1)
    }
    return rows.map((row, i) => {
      const id = idOrNull(row.id)
      const target: CourseSelection | null =
        id && isCourseId(row.id) && idCounts.get(id) === 1
          ? {
              scope,
              id: row.id,
              ownerId: row.ownerId,
              linkedId: row.linkedId,
              userId: row.userId,
              status: row.status,
              ...(isCourseVersion(row.version) ? { version: row.version } : {}),
              ...(row.caseCode ? { caseCode: row.caseCode } : {}),
              ...(isAssignmentRevision(row.assignmentRevision)
                ? { assignmentRevision: row.assignmentRevision }
                : {}),
              ...(row.handoff ? { handoff: row.handoff } : {}),
              ...(row.management ? { management: row.management } : {}),
              requestActionDate: requestActionDates?.get(id),
            }
          : null
      return { label: labels[i], name: row.name, target }
    })
  })
}

export function courseReadError(error: CourseFailure, queue = false): string {
  switch (error.kind) {
    case "unauthorized":
    case "forbidden":
      return "Доступ к разделу или карточке ограничен."
    case "notFound":
      if (queue)
        return "Этот раздел пока недоступен в API. Другие разделы меню доступны."
      return "Карточка не найдена. Откройте список заново."
      break
    case "conflict":
      if (
        error.code === "handoff_changed" ||
        error.code === "handoff_busy" ||
        error.code === "handoff_selection_required"
      )
        return "Назначение изменилось. Откройте список заявок заново."
      if (error.code === "VERSION_STALE")
        return "Версия карточки изменилась. Откройте её заново."
      if (error.code === "COURSE_ARCHIVED")
        return "Курс перемещён в архив. Откройте список заново."
      break
  }
  return queue
    ? "Не удалось загрузить список. Откройте раздел ещё раз."
    : "Не удалось загрузить карточку. Откройте её заново."
}

function changedSelection(
  ctx: MyContext,
  selection: CourseSelection,
  detail: ClientDetail | RequestDetail
): string | undefined {
  const request = "_id" in detail ? detail : undefined
  if (
    selection.management &&
    (!request?.management ||
      request.management.handoffRevision !==
        selection.management.handoffRevision ||
      request.expectedVersion !== selection.version ||
      request.assignmentRevision !== selection.assignmentRevision)
  )
    return "Назначение изменилось. Откройте список заявок заново."
  if (
    request &&
    selection.assignmentRevision !== undefined &&
    request.assignmentRevision !== selection.assignmentRevision
  )
    return "Назначение изменилось. Откройте список заявок заново."
  if (selection.handoff) {
    const latest = request?.handoffSelection
    if (
      latest?.owner === selection.handoff.owner &&
      latest.revision === selection.handoff.revision &&
      detail.status === selection.status &&
      (selection.version === undefined ||
        detail.expectedVersion === selection.version) &&
      detail.caseCode === selection.caseCode
    )
      return
    return "Назначение изменилось. Откройте список заявок заново."
  }
  const client = "_id" in detail ? undefined : detail
  const healthy = detail.caseCode === undefined
  const ownerId = healthy
    ? idOrNull(detail.psychologistId)
    : request
    ? idOrNull(request.psychologist?._id)
    : selection.ownerId
  if (
    ownerId !== selection.ownerId ||
    (client && idOrNull(client.user?._id) !== selection.userId)
  )
    return "Выбор устарел. Назначение или карточка изменились."
  if (detail.status !== selection.status)
    return detail.status === "archived"
      ? "Карточка перемещена в архив. Откройте список заново."
      : "Карточка вернулась в рабочий список или изменила состояние. Откройте список заново."
  if (
    detail.caseCode === "VERSION_STALE" ||
    (healthy &&
      selection.version !== undefined &&
      detail.expectedVersion !== selection.version)
  )
    return "Версия карточки изменилась. Откройте её заново."
  const linkedId = client
    ? healthy
      ? idOrNull(detail.therapyRequestId)
      : idOrNull(client.therapyRequest?._id)
    : idOrNull(detail.clientEntryId)
  // An Admin may see a new problem on an otherwise identical read-only card.
  const restrictedAdminView =
    selection.scope === SUBMENU_TYPES.ALL_THERAPY_REQUESTS &&
    ctx.session.user?.roles.includes(ROLES.ADMIN) &&
    selection.caseCode === undefined &&
    request?.caseCode !== undefined &&
    request.allowedActions.length === 0
  if (
    linkedId !== selection.linkedId ||
    (detail.caseCode !== selection.caseCode && !restrictedAdminView)
  )
    return "Выбор устарел. Откройте карточку заново."
}

export async function readSelectedCourse<T>(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  selection: CourseSelection,
  project: (detail: ClientDetail | RequestDetail) => Promise<T> | T
): Promise<{ value: T } | { message: string }> {
  if (!canReadCourseQueue(ctx, selection.scope))
    return { message: "Доступ к разделу или карточке ограничен." }
  if (
    selection.scope !== SUBMENU_TYPES.ALL_THERAPY_REQUESTS &&
    idOrNull(ctx.session.psychologist?._id) !== selection.ownerId
  )
    return { message: "Выбор устарел. Откройте список заново." }
  const result = await readCurrentCourse(
    conversation,
    ctx,
    selection,
    async (detail) => {
      const message = changedSelection(ctx, selection, detail)
      return message ? { message } : { value: await project(detail) }
    }
  )
  return result.kind === "success"
    ? result.value
    : { message: courseReadError(result) }
}

export async function readCurrentCourse<T>(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  selection: CourseSelection,
  project: (detail: ClientDetail | RequestDetail) => Promise<T> | T
) {
  if (
    !canReadCourseQueue(ctx, selection.scope) ||
    (selection.scope !== SUBMENU_TYPES.ALL_THERAPY_REQUESTS &&
      idOrNull(ctx.session.psychologist?._id) !== selection.ownerId)
  )
    return { kind: "forbidden" } as const
  return safeCourseExternal(conversation, "read", async () => {
    const detail =
      selection.scope === SUBMENU_TYPES.PSYCHOLOGIST_CLIENTS
        ? await getClientDetail(ctx, selection.id)
        : selection.handoff
        ? await getLinkedTherapyRequest(ctx, selection.id, selection.handoff)
        : await getTherapyRequest(ctx, selection.id)
    return project(detail)
  })
}

export const courseStatusLabel = {
  active: "В работе",
  accepted: "Принята",
  pending: "Новая",
  archived: "В архиве",
}

export function courseArchiveFields(detail: ClientDetail | RequestDetail) {
  const date =
    detail.caseCode === undefined
      ? dateText(detail.archive?.archivedAt ?? detail.transitionedAt)
      : undefined
  return {
    Статус: courseStatusLabel[detail.status],
    "Дата архива": detail.status === "archived" ? date : undefined,
    "Состояние изменено": detail.status !== "archived" ? date : undefined,
  }
}
