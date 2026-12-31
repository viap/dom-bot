import { systemArchiveReasonText } from "@/api/common/courseResponse"
import { canManageRequest } from "@/api/controllerTherapyRequests/manageTherapyRequest"
import {
  assignmentSelection,
  exactDate,
  isAcceptanceContinuation,
} from "@/api/controllerTherapyRequests/assignmentSelection"
import { getTherapySessions } from "@/api/controllerTherapySessions/getTherapySessions"
import {
  clientGenderLabels,
  requestCategoryLabels,
} from "@/common/consts/therapyRequestAnalytics"
import { currentUserAlias } from "@/common/consts/currentUserAlias"
import type { ClientDetail, RequestDetail } from "@/common/dto/course.dto"
import type { ClientDto } from "@/common/dto/client.dto"
import type { TherapySessionDto } from "@/common/dto/therapySession.dto"
import type { DataStructure } from "@/common/types/dataStructure"
import type { MyContext } from "@/common/types/myContext"
import { ROLES } from "@/common/enums/roles"
import { SocialNetworks } from "@/common/enums/socialNetworks"
import { getLocalDateString } from "@/common/utils/getLocalDateString"
import { getLocalTimeString } from "@/common/utils/getLocalTimeString"
import { getTextOfContactsData } from "@/common/utils/getTextOfContactsData"
import { getTextOfData } from "@/common/utils/getTextOfData"
import { ReplyMarkup } from "@/common/utils/replyMarkup"
import { courseTransitionOffer } from "@/conversations/courseTransition"
import { CONVERSATION_NAMES as CONVERSATION } from "@/conversations/enums/conversationNames"
import type {
  NewCourseSessionTarget,
  SessionFormDefaults,
} from "@/conversations/therapySessions/add"
import { SUBMENU_TYPES } from "../enums/submenuTypes"
import type { PartialMenuBlockItemsProps } from "../types/menuBlockItemsProps"
import {
  courseArchiveFields,
  idOrNull,
  requestName,
  type CourseSelection,
} from "./courseQueue"

const snippet = (value: string | undefined, length = 700) =>
  value && value.length > length ? value.slice(0, length) + "…" : value
const handoffPhonePattern = /^\+[1-9]\d{6,14}$/

const action = (
  name: string,
  conversation: CONVERSATION,
  props: unknown[]
) => ({
  name,
  conversation,
  props,
})

export function courseCard(
  ctx: MyContext,
  selection: CourseSelection,
  detail: ClientDetail | RequestDetail,
  headerLength: number
) {
  const items: PartialMenuBlockItemsProps[] = []
  let sessionTarget: NewCourseSessionTarget | undefined
  let contentLink: PartialMenuBlockItemsProps["contentLink"]
  let fields: DataStructure = {}
  let contactsText: string | undefined
  let requestText: string | undefined
  const current =
    detail.caseCode === undefined &&
    detail.status !== "archived" &&
    !detail.resumeTransition &&
    (!!selection.version || !!selection.handoff)
  const transition =
    "_id" in detail && detail.management
      ? undefined
      : courseTransitionOffer(
          ctx,
          selection,
          "_id" in detail
            ? { ...detail, name: requestName(detail.name) }
            : detail
        )
  if ("_id" in detail) {
    const roles = ctx.session.user?.roles ?? []
    const psychologist = detail.psychologist?.user
    const psychologistTelegram =
      selection.scope === SUBMENU_TYPES.ALL_THERAPY_REQUESTS &&
      !detail.handoffSelection &&
      !detail.management
        ? psychologist?.contacts?.find(
            (contact) => contact.network === SocialNetworks.Telegram
          )?.username
        : undefined
    const contacts = [detail.directContact, detail.secondaryContact]
    if (selection.handoff) {
      const phone = contacts.find((contact) => contact?.type === "phone")
      if (phone && handoffPhonePattern.test(phone.phoneE164))
        contentLink = {
          text: "Открыть WhatsApp",
          url: `https://wa.me/${phone.phoneE164.slice(1)}`,
        }
    }
    requestText = detail.descr
    fields = {
      Имя: snippet(requestName(detail.name), 160),
      "Дата и время": Number.isFinite(Date.parse(detail.createdAt))
        ? getLocalDateString(detail.createdAt) +
          " в " +
          getLocalTimeString(detail.createdAt)
        : undefined,
      Запрос:
        requestText ??
        (selection.handoff ? "Заявитель не оставил комментарий" : undefined),
      Специализация: snippet(detail.specialization, 150),
      Формат:
        detail.consultationFormat === "online"
          ? "Онлайн"
          : detail.consultationFormat === "in_person_tbilisi"
          ? "Очно в Тбилиси"
          : snippet(detail.consultationFormat, 150),
      Пол: detail.clientGender && clientGenderLabels[detail.clientGender],
      Категория:
        detail.requestCategory && requestCategoryLabels[detail.requestCategory],
      Психолог:
        psychologist?.name &&
        [
          snippet(psychologist.name, 120),
          psychologistTelegram && "@" + psychologistTelegram,
        ]
          .filter(Boolean)
          .join(" · "),
      "Дата назначения": exactDate(detail.assignedAt)
        ? getLocalDateString(detail.assignedAt) +
          " в " +
          getLocalTimeString(detail.assignedAt)
        : undefined,
      "Ожидаю ответа клиента": exactDate(detail.waitingForClientAt)
        ? getLocalDateString(detail.waitingForClientAt) +
          " в " +
          getLocalTimeString(detail.waitingForClientAt)
        : undefined,
      "Заявка принята": detail.accepted ? "да" : "нет",
    }
    contactsText = selection.handoff
      ? contacts.map(handoffContactText).filter(Boolean).join("\n")
      : getTextOfContactsData(detail.contacts?.slice(0, 8) ?? [])
    const decision = selection.management
      ? {
          context: "general" as const,
          expectedAssignmentRevision: selection.assignmentRevision!,
          expectedCourseVersion: selection.version!,
          expectedOwner: selection.ownerId,
        }
      : assignmentSelection(
          detail,
          selection.scope === SUBMENU_TYPES.ALL_THERAPY_REQUESTS
            ? "general"
            : "personal"
        )
    const props = [
      {
        _id: detail._id,
        // The edit form submits a non-empty default when the name is skipped.
        name:
          selection.scope === SUBMENU_TYPES.ALL_THERAPY_REQUESTS
            ? requestName(detail.name, "")
            : requestName(detail.name),
        descr: detail.descr,
        ...(detail.psychologist?._id && {
          psychologist: { _id: detail.psychologist._id },
        }),
        ...(detail.caseCode === undefined && {
          expectedVersion: detail.expectedVersion,
        }),
        ...(decision && { assignmentSelection: decision }),
        ...(detail.acceptanceContinuation && {
          acceptanceContinuation: detail.acceptanceContinuation,
        }),
        ...(detail.assignmentRevision !== undefined && {
          assignmentRevision: detail.assignmentRevision,
        }),
        ...(detail.acceptancePending && { acceptancePending: true }),
        ...(selection.handoff && { handoffSelection: selection.handoff }),
        ...(selection.management && { management: selection.management }),
      },
    ]
    if (selection.scope === SUBMENU_TYPES.PSYCHOLOGIST_THERAPY_REQUESTS) {
      const requestDate = selection.requestActionDate
        ? " от " + selection.requestActionDate
        : ""
      if (
        detail.status === "pending" &&
        !detail.accepted &&
        selection.ownerId &&
        ((current && !!decision && !detail.acceptancePending) ||
          (detail.caseCode === "ACCEPTANCE_PENDING" &&
            detail.allowedActions.includes("continueAcceptance") &&
            isAcceptanceContinuation(detail.acceptanceContinuation)))
      ) {
        items.push(
          action(
            detail.acceptancePending
              ? "Продолжить принятие"
              : "Принять заявку" + requestDate,
            CONVERSATION.THERAPY_REQUEST_ACCEPT,
            props
          )
        )
      }
      if (
        current &&
        decision &&
        detail.status === "pending" &&
        !detail.acceptancePending
      ) {
        if (detail.canMarkWaiting && !detail.waitingForClientAt)
          items.push(
            action(
              "Ожидаю ответа клиента",
              CONVERSATION.THERAPY_REQUEST_WAITING,
              props
            )
          )
        items.push(
          action(
            "Вернуть администратору" + requestDate,
            CONVERSATION.THERAPY_REQUEST_REJECT,
            props
          )
        )
        items.push(
          action(
            "Передать другому психологу",
            CONVERSATION.THERAPY_REQUEST_TRANSFER,
            props
          )
        )
      }
    } else if (
      current &&
      selection.management &&
      detail.management &&
      decision &&
      detail.status === "pending" &&
      !detail.accepted &&
      !detail.acceptancePending
    ) {
      const actions = [
        [
          "transfer",
          "Передать другому психологу",
          CONVERSATION.THERAPY_REQUEST_TRANSFER,
        ],
        ["edit", "Редактировать заявку", CONVERSATION.THERAPY_REQUEST_EDIT],
        ["close", "Закрыть до принятия", CONVERSATION.THERAPY_REQUEST_CLOSE],
        [
          "delete",
          "Удалить заявку" +
            (Number.isFinite(Date.parse(detail.createdAt))
              ? " от " + getLocalDateString(detail.createdAt)
              : ""),
          CONVERSATION.THERAPY_REQUEST_DELETE,
        ],
      ] as const
      for (const [command, label, conversation] of actions) {
        if (
          selection.management.actions.includes(command) &&
          detail.management.actions.includes(command) &&
          canManageRequest(ctx, command)
        )
          items.push(action(label, conversation, props))
      }
    } else if (
      current &&
      !selection.management &&
      !detail.management &&
      // A fresh read-only detail overrides a previously actionable selection.
      detail.allowedActions.length > 0 &&
      detail.status === "pending" &&
      !detail.acceptancePending
    ) {
      if (decision)
        items.push(
          action(
            "Передать другому психологу",
            CONVERSATION.THERAPY_REQUEST_TRANSFER,
            props
          )
        )
      items.push(
        action("Редактировать заявку", CONVERSATION.THERAPY_REQUEST_EDIT, props)
      )
      if (roles.includes(ROLES.ADMIN))
        items.push(
          action(
            "Удалить заявку" +
              (Number.isFinite(Date.parse(detail.createdAt))
                ? " от " + getLocalDateString(detail.createdAt)
                : ""),
            CONVERSATION.THERAPY_REQUEST_DELETE,
            props
          )
        )
    }
  } else if (detail.user) {
    const courseSessionCount =
      detail.caseCode === undefined ? detail.sessions.length : undefined
    requestText = detail.therapyRequest?.descr
    fields = {
      Имя: snippet(detail.user.name, 160),
      Запрос: requestText,
      Описание: snippet(detail.descr),
      "Сессии с клиентом": detail.personSessionCount,
      "Сессии курса": courseSessionCount,
      "Часы курса":
        detail.caseCode === undefined
          ? Number(
              (
                detail.sessions.reduce(
                  (total, session) =>
                    total +
                    (Number.isFinite(session.duration) ? session.duration : 0),
                  0
                ) / 60
              ).toFixed(2)
            )
          : undefined,
    }
    contactsText = getTextOfContactsData(
      detail.user.contacts?.slice(0, 8) ?? []
    )
    const client = {
      user: { _id: detail.user._id, name: detail.user.name },
      clientEntryId: selection.id,
      ...(detail.therapyRequest && {
        therapyRequest: { _id: detail.therapyRequest._id },
      }),
    } as ClientDto & { clientEntryId: string }
    if ((detail.personSessionCount ?? courseSessionCount ?? 0) > 0) {
      items.push({
        name: "Список сессий",
        submenu: SUBMENU_TYPES.PSYCHOLOGIST_CLIENT_THERAPY_SESSIONS,
      })
    }
    if (current && detail.caseCode === undefined) {
      sessionTarget = {
        clientId: detail.user._id,
        clientEntryId: selection.id,
        ...(detail.therapyRequestId && {
          therapyRequestId: detail.therapyRequestId,
        }),
      }
      items.push(
        action("Добавить сессию", CONVERSATION.THERAPY_SESSION_ADD, [])
      )
      items.push(
        action("Редактировать описание", CONVERSATION.CLIENT_EDIT, [client])
      )
      if (!selection.linkedId && detail.sessions.length === 0)
        items.push(
          action("Удалить карточку", CONVERSATION.CLIENT_DELETE, [client])
        )
    }
  }
  const { Статус: status, ...archiveFields } = courseArchiveFields(detail)
  const comment =
    detail.caseCode === undefined
      ? detail.archive?.comment || undefined
      : undefined
  const archive = getTextOfData("", {
    ...archiveFields,
    Причина:
      detail.caseCode === undefined && detail.archive?.reason
        ? systemArchiveReasonText[detail.archive.reason]
        : undefined,
    Комментарий: comment,
  })
  const notice =
    detail.caseCode !== undefined
      ? detail.caseCode === "ACCEPTANCE_PENDING"
        ? "Принятие не завершено. Продолжение доступно из назначенной заявки."
        : "Требуется проверка администратором."
      : detail.resumeTransition?.action === "archive"
      ? "Архивирование не завершено. Откройте карточку заново или обратитесь к администратору."
      : ""
  const render = () =>
    [
      [
        getTextOfData("", fields),
        contactsText,
        getTextOfData("", { Статус: status }),
      ]
        .filter(Boolean)
        .join("\n"),
      archive,
      ReplyMarkup.escapeForParseModeV2(notice),
    ]
      .filter(Boolean)
      .join(ReplyMarkup.doubleNewLine)
  let text = render()
  let separateRequest: string | undefined
  // Count the escaped card conservatively, including the heading added by MenuBlock.
  if (requestText && headerLength + text.length > 4096) {
    separateRequest = requestText
    delete fields.Запрос
    text = render()
  }
  return {
    contentLink,
    text,
    separateRequest,
    retainedContent: comment
      ? getTextOfData("_id" in detail ? "Заявка" : "Карточка клиента", {
          Статус: status,
          ...archiveFields,
        })
      : (true as const),
    transition,
    sessionTarget,
    historyCount:
      detail.caseCode === undefined ? detail.history?.length ?? 0 : 0,
    items,
  }
}

export function courseHistory(detail: ClientDetail | RequestDetail) {
  return detail.caseCode === undefined
    ? (detail.history ?? []).map((event, i) => {
        const action = event.action === "archive" ? "В архив" : "Восстановление"
        const date = Number.isFinite(Date.parse(event.at))
          ? getLocalDateString(event.at)
          : ""
        return {
          label: [action, date, i + 1].filter(Boolean).join(" · "),
          text: getTextOfData("", {
            Действие: action,
            Дата: date || undefined,
            Причина: event.reason
              ? systemArchiveReasonText[event.reason]
              : undefined,
            Комментарий: event.comment || undefined,
          }),
          retainedContent: event.comment
            ? getTextOfData("Событие архива", {
                Действие: action,
                Дата: date || undefined,
              })
            : (true as const),
        }
      })
    : []
}

export function handoffContactText(contact: RequestDetail["directContact"]) {
  if (
    contact?.type === "telegram" &&
    /^[A-Za-z0-9_]{5,32}$/.test(contact.username)
  ) {
    const label = ReplyMarkup.escapeForParseModeV2(`@${contact.username}`)
    const hint = contact.verified ? "" : " · username не подтверждён"
    return `[${label}](https://t.me/${
      contact.username
    })${ReplyMarkup.escapeForParseModeV2(hint)}`
  }
  if (contact?.type === "phone" && handoffPhonePattern.test(contact.phoneE164))
    return getTextOfData("", { Телефон: contact.phoneE164 })
}

export async function lastSessionDefaults(
  ctx: MyContext,
  clientId: string
): Promise<SessionFormDefaults | null> {
  const sessions = await getTherapySessions(ctx, currentUserAlias, clientId)
  const owner = idOrNull(ctx.session.psychologist?._id)
  const person = idOrNull(clientId)
  let latest: TherapySessionDto | undefined
  for (const session of sessions) {
    if (
      idOrNull(session.psychologist?._id) === owner &&
      idOrNull(session.client?._id) === person &&
      Number.isFinite(Date.parse(session.createdAt)) &&
      (!latest || Date.parse(session.createdAt) > Date.parse(latest.createdAt))
    )
      latest = session
  }
  return latest?.price
    ? { duration: latest.duration, price: latest.price }
    : null
}
