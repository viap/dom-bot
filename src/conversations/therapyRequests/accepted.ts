import { safeCourseExternal } from "@/api/common/courseOutcome"
import { getClientDetail } from "@/api/controllerPsychologists/clientEntry"
import { getPsychologistTherapyRequests } from "@/api/controllerTherapyRequests/getPsychologistTherapyRequests"
import { getTherapyRequest } from "@/api/controllerTherapyRequests/getTherapyRequest"
import { getLinkedTherapyRequest } from "@/api/controllerTherapyRequests/linkedTherapyRequest"
import type { MyContext } from "@/common/types/myContext"
import { ReplyMarkup } from "@/common/utils/replyMarkup"
import MenuBlock from "@/components/MenuBlock/menuBlock"
import { SUBMENU_TYPES } from "@/components/MenuBlock/enums/submenuTypes"
import { MENU_ITEM_TYPES } from "@/components/MenuBlock/enums/menuItemTypes"
import {
  courseCardMenuItem,
  loadCourseMenu,
} from "@/components/MenuBlock/submenus/browseCourseQueue"
import {
  idOrNull,
  type CourseSelection,
} from "@/components/MenuBlock/submenus/courseQueue"
import { CONVERSATION_NAMES } from "@/conversations/enums/conversationNames"
import { isPersonalCourseActor } from "@/conversations/coursePrompt"
import type { Conversation } from "@grammyjs/conversations"

export const acceptedText =
  "Заявка принята.\n\nКлиент добавлен в ваш список. Теперь вы можете вести учёт сессий и комиссии."

export async function showAcceptedRequest(
  conversation: Conversation<MyContext>,
  ctx: MyContext,
  requestId: string,
  linked: boolean
) {
  const pair = await safeCourseExternal(
    conversation,
    "read",
    async (): Promise<CourseSelection | null> => {
      if (!isPersonalCourseActor(ctx)) return null
      // Acceptance may have advanced the handoff. Only a new personal read supplies that pair.
      const row = linked
        ? (await getPsychologistTherapyRequests(ctx, { accepted: true })).find(
            (row) => row._id === requestId
          )
        : undefined
      const request = linked
        ? row?.handoffSelection &&
          (await getLinkedTherapyRequest(ctx, requestId, row.handoffSelection))
        : await getTherapyRequest(ctx, requestId)
      const owner = ctx.session.psychologist?._id
      if (
        !request ||
        request.caseCode !== undefined ||
        !request.accepted ||
        request.status !== "accepted" ||
        request.psychologistId !== owner ||
        !request.clientEntryId ||
        request.acceptancePending
      )
        return null
      const client = await getClientDetail(ctx, request.clientEntryId)
      if (
        client.caseCode !== undefined ||
        client.status !== "active" ||
        client.psychologistId !== owner ||
        client.therapyRequestId !== requestId ||
        client.clientEntryId !== request.clientEntryId ||
        !client.user?._id ||
        client.resumeTransition
      )
        return null
      return {
        scope: SUBMENU_TYPES.PSYCHOLOGIST_CLIENTS,
        id: client.clientEntryId,
        ownerId: idOrNull(owner),
        linkedId: idOrNull(requestId),
        userId: idOrNull(client.user._id),
        status: client.status,
        version: client.expectedVersion,
      }
    }
  )
  if (pair.kind === "success" && pair.value) {
    const clientItem = courseCardMenuItem("Перейти к клиенту", pair.value)
    const prepared = MenuBlock.getPreparedMenu(clientItem)
    const card = await loadCourseMenu(
      conversation,
      ctx,
      prepared,
      SUBMENU_TYPES.COURSE_CARD,
      0
    )
    const session = card.items.find(
      (item) => item.conversation === CONVERSATION_NAMES.THERAPY_SESSION_ADD
    )
    if (session) {
      return {
        ctx,
        screenParent: MENU_ITEM_TYPES.CLIENTS_LIST,
        screen: {
          name: "",
          content: ReplyMarkup.escapeForParseModeV2(acceptedText),
          privateContent: true,
          items: [session, clientItem],
        },
      }
    }
  }
  await ctx.reply(
    "Заявка принята. Не удалось загрузить карточку клиента. Откройте «Мои клиенты»."
  )
  return { ctx, goTo: MENU_ITEM_TYPES.CLIENTS_LIST, goToFromTheTop: true }
}
