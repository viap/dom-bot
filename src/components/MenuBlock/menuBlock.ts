import { getAttentionRequests } from "@/api/controllerTherapyRequests/getAttentionRequests"
import { getReminderTherapyRequest } from "@/api/controllerTherapyRequests/reminderTherapyRequest"
import { safeCourseExternal } from "@/api/common/courseOutcome"
import { safeExternal } from "@/common/utils/safeExternal"
import { getSafeErrorDetails } from "@/common/utils/getSafeErrorDetails"
import { PropType } from "@/api/type/propType"
import { Conversation } from "@grammyjs/conversations"
import { randomUUID } from "crypto"
import { InlineKeyboard, Keyboard } from "grammy"
// import { ClientDto } from "@/common/dto/client.dto"
// import { TherapyRequestDto } from "@/common/dto/therapyRequest.dto"
// import { TherapySessionDto } from "@/common/dto/therapySession.dto"
// import { UserDto } from "@/common/dto/user.dto"
import { ACTION_BUTTON_TEXTS } from "@/common/enums/actionButtonTexts"
import { BOT_ERRORS } from "@/common/enums/botErrors"
import { ROLES } from "@/common/enums/roles"
import { throwIfUpdateReleased } from "@/common/middlewares/updateWatchdog"
import { MyContext } from "@/common/types/myContext"
import { ReplyMarkup } from "@/common/utils/replyMarkup"
import toFirstCapitalLetter from "@/common/utils/toFirstCapitalLetter"
import { BotConversations } from "@/conversations/index"
import { BotConversation } from "@/conversations/types/botConversation"
import { ConversationResult } from "@/conversations/types/conversationResult"
import { defaultRoles } from "./consts/defaultRoles"
import { MENU_ITEM_TYPES } from "./enums/menuItemTypes"
import { SUBMENU_TYPES } from "./enums/submenuTypes"
import { trackCourseDetailMessage } from "@/common/utils/closeCourseDetailMessage"
import {
  courseCardMenuItem,
  loadCourseMenu,
} from "./submenus/browseCourseQueue"
import {
  type CourseSelection,
  canReadCourseQueue,
  idOrNull,
  isCourseQueue,
} from "./submenus/courseQueue"
import {
  // getTherapySessionMenuItem,
  loadTherapySessionsMenuItems,
} from "./submenus/getTherapySessionsMenuItems"
import {
  // getUserMenuItem,
  loadUsersMenuItems,
} from "./submenus/getUsersMenuItems"
import { MenuBlockItemsParams } from "./types/menuBlockItemsParams"
import {
  MenuBlockItemsProps,
  PartialMenuBlockItemsProps,
} from "./types/menuBlockItemsProps"
import { MenuBlockOptions } from "./types/menuBlockOptions"
import {
  getNextButtonText,
  getPrevButtonText,
} from "./utils/getPaginationButtons"

const defaultItemsParams: MenuBlockItemsParams = {
  filter: "",
  pageNumber: 0,
  pagesCount: 1,
}

const defaultMenuOptions: MenuBlockOptions = {
  maxItemsOnScreen: 10,
  withNavigationButtons: true,
  columns: 1,
  withSearch: false,
}
function visiblePage(items: MenuBlockItemsProps[], page: number, size: number) {
  return items.slice(page * size, page * size + size).map((item) => ({
    text: item.name,
    key: item.key,
  }))
}

function splitRequest(text: string): string[] {
  const chars = Array.from(text)
  const parts: string[] = []
  // Leave room for the part label and keep trailing whitespace after the next label.
  const limit = 4000
  for (let start = 0; start < chars.length; ) {
    let end = Math.min(start + limit, chars.length)
    if (end < chars.length) {
      while (end > start && /\s/.test(chars[end - 1])) end--
      if (end === start) end = start + limit
    }
    parts.push(chars.slice(start, end).join(""))
    start = end
  }
  return parts
}

export default class MenuBlock {
  static getPreparedMenu(
    sourceMenu: PartialMenuBlockItemsProps,
    parent?: MenuBlockItemsProps,
    roles: Array<ROLES> = defaultRoles
  ): MenuBlockItemsProps {
    const menu = {
      ...sourceMenu,
      key: sourceMenu.key || randomUUID(),
      parent: sourceMenu.parent || parent,
      roles: sourceMenu.roles || parent?.roles || roles,
    } as MenuBlockItemsProps

    menu.items = (menu.items || []).map((item) => {
      return this.getPreparedMenu(item, menu, item.roles || menu.roles)
    })

    return menu
  }

  static getMenuFilteredByRoles(
    sourceMenu: PartialMenuBlockItemsProps,
    availableRoles: Array<ROLES> = defaultRoles
  ) {
    const menu = {
      ...sourceMenu,
      items: (sourceMenu.items || [])
        .filter((item) => {
          return (item.roles || sourceMenu.roles || defaultRoles).find((role) =>
            availableRoles.includes(role)
          )
        })
        .map((item) => {
          return this.getMenuFilteredByRoles(item, availableRoles)
        }),
    } as MenuBlockItemsProps

    return menu
  }

  // The root is static: no preloaded submenus, search or navigation row.
  static firstPageLabels(menu: PartialMenuBlockItemsProps, roles: ROLES[]) {
    const root = this.getMenuFilteredByRoles(
      menu,
      roles.length ? roles : undefined
    )
    const size =
      root.options?.maxItemsOnScreen ?? defaultMenuOptions.maxItemsOnScreen
    return visiblePage(root.items ?? [], 0, size).map((item) => item.text)
  }

  private current: MenuBlockItemsProps
  private menu: MenuBlockItemsProps

  private options: MenuBlockOptions = defaultMenuOptions
  private visibleItems: { text: string; key: string }[] = []

  private itemsParams: MenuBlockItemsParams = {
    filter: defaultItemsParams.filter,
    pageNumber: defaultItemsParams.pageNumber,
    pagesCount: defaultItemsParams.pagesCount,
  }

  constructor(
    private conversation: Conversation<MyContext>,
    private ctx: MyContext,
    menu: PartialMenuBlockItemsProps,
    options?: Partial<MenuBlockOptions>
  ) {
    const sessionUser = ctx.session.user
    const userRoles = sessionUser?.roles?.length ? sessionUser.roles : undefined

    this.menu = MenuBlock.getPreparedMenu(
      MenuBlock.getMenuFilteredByRoles(menu as MenuBlockItemsProps, userRoles)
    )

    this.current = this.menu
    this.options = Object.assign(
      {},
      defaultMenuOptions,
      this.current.options,
      options
    )

    this.setDefaultItemsParams()
  }

  set currentItems(items: Array<MenuBlockItemsProps>) {
    this.current.items = items
  }

  get currentItems(): Array<MenuBlockItemsProps> {
    return this.current.items || []
  }

  get currentOptions(): MenuBlockOptions {
    return this.current.options
      ? Object.assign({}, this.options, this.current.options)
      : this.options
  }

  private navigationKeyboard(includeRoot = false): Keyboard {
    const topButtonsKeyboard = new Keyboard([])

    if (
      this.currentOptions.withNavigationButtons &&
      (includeRoot || this.current !== this.menu)
    ) {
      topButtonsKeyboard.row(
        { text: ACTION_BUTTON_TEXTS.BACK },
        { text: ACTION_BUTTON_TEXTS.MAIN_MENU }
      )
    }

    return topButtonsKeyboard
  }

  private get filterKeyboard(): Keyboard {
    const filterKeyboard = new Keyboard([])

    if (this.currentOptions.withSearch && this.itemsParams.filter) {
      filterKeyboard.row({ text: ACTION_BUTTON_TEXTS.SEARCH_CLEAN })
    }

    return filterKeyboard
  }

  private get paginationKeyboard(): Keyboard {
    const bottomButtonsKeyboard = new Keyboard()

    if (this.itemsParams.pagesCount > 1 && this.itemsParams.pageNumber > 0) {
      bottomButtonsKeyboard.add(getPrevButtonText(this.itemsParams))
    }

    if (
      this.itemsParams.pagesCount > 1 &&
      this.itemsParams.pageNumber < this.itemsParams.pagesCount - 1
    ) {
      bottomButtonsKeyboard.add(getNextButtonText(this.itemsParams))
    }

    return new Keyboard(
      bottomButtonsKeyboard.keyboard.filter((row) => row.length)
    )
  }

  private setDefaultItemsParams() {
    this.itemsParams.filter = ""
    this.itemsParams.pageNumber = defaultItemsParams.pageNumber
    this.itemsParams.pagesCount = defaultItemsParams.pagesCount
  }

  private updatePaginationParams(itemsLength: number) {
    this.itemsParams.pagesCount = Math.ceil(
      itemsLength / this.currentOptions.maxItemsOnScreen
    )

    this.itemsParams.pageNumber =
      this.itemsParams.pageNumber >= 0 &&
      this.itemsParams.pageNumber < this.itemsParams.pagesCount
        ? this.itemsParams.pageNumber
        : 0
  }

  private findItem(
    itemKey?: string,
    item?: MenuBlockItemsProps,
    direction: "up" | "down" = "down"
  ): MenuBlockItemsProps | undefined {
    const menu = item || this.menu

    if (menu.key === itemKey || !itemKey) {
      return menu
    } else if (direction === "down") {
      if (menu.items?.length) {
        for (const child of menu.items) {
          const foundRes = this.findItem(itemKey, child, direction)
          if (foundRes) {
            return foundRes
          }
        }
      }
      return undefined
    } else if (direction === "up" && menu.parent) {
      return this.findItem(itemKey, menu.parent, direction)
    }
  }

  private makeAction(text: string) {
    switch (text) {
      case ACTION_BUTTON_TEXTS.SEARCH_CLEAN:
        this.itemsParams.filter = ""
        this.itemsParams.pageNumber = 0
        break
      case getNextButtonText(this.itemsParams):
        this.nextPage()
        break
      case getPrevButtonText(this.itemsParams):
        this.prevPage()
        break
      case ACTION_BUTTON_TEXTS.BACK:
        this.selectParent()
        break
      case ACTION_BUTTON_TEXTS.MAIN_MENU:
        this.selectRoot()
        break
      default:
        this.selectByText(text)
        break
    }
  }

  private async loadSubmenuItems(parent: MenuBlockItemsProps = this.current) {
    let items: Array<PartialMenuBlockItemsProps> = []

    const props: [
      MyContext,
      MenuBlockItemsProps,
      PropType<MenuBlockItemsProps, "props">
    ] = [this.ctx, parent, parent.props || []]

    const submenu = parent.submenu
    if (
      isCourseQueue(submenu) ||
      submenu === SUBMENU_TYPES.COURSE_CARD ||
      submenu === SUBMENU_TYPES.COURSE_HISTORY ||
      submenu === SUBMENU_TYPES.COURSE_HISTORY_EVENT ||
      submenu === SUBMENU_TYPES.COURSE_SESSIONS ||
      submenu === SUBMENU_TYPES.COURSE_SESSION
    ) {
      let headerLength = 0
      if (submenu === SUBMENU_TYPES.COURSE_CARD) {
        // A failed reload must not display the previously selected request or actions.
        delete parent.content
        delete parent.separateRequest
        delete parent.contentLink
        delete parent.retainedContent
        parent.items = []
        const heading = this.getItemHeading(parent)
        if (heading)
          headerLength = heading.length + ReplyMarkup.doubleNewLine.length
      }
      const course = await loadCourseMenu(
        this.conversation,
        this.ctx,
        parent,
        submenu,
        headerLength
      )
      items = course.items
      parent.content = course.content
      parent.separateRequest = course.separateRequest
      parent.contentLink = course.contentLink
      parent.retainedContent = course.retainedContent
    }

    switch (submenu) {
      case SUBMENU_TYPES.ALL_USERS:
        items = await safeExternal(this.conversation, async () => {
          return await loadUsersMenuItems(...props)
        })
        break

      case SUBMENU_TYPES.PSYCHOLOGIST_CLIENT_THERAPY_SESSIONS:
        items = await safeExternal(this.conversation, async () => {
          return await loadTherapySessionsMenuItems(...props)
        })
        break
    }

    const sessionUser = this.ctx.session.user
    const userRoles = sessionUser?.roles?.length ? sessionUser.roles : undefined

    parent.items = items.map((item) => {
      const filteredItems = MenuBlock.getPreparedMenu(
        MenuBlock.getMenuFilteredByRoles(item, userRoles),
        parent
      )

      return filteredItems
    })
  }

  getItemBreadCrumbsString(item: MenuBlockItemsProps = this.current): string {
    const result = [item.name]

    let parent = item.parent
    while (parent) {
      result.push(parent.name)
      parent = parent.parent
    }

    return result.reverse().map(toFirstCapitalLetter).join(" > ")
  }

  private getItemHeading(item: MenuBlockItemsProps) {
    const filterValue = this.itemsParams.filter
      ? `🔎 по "${this.itemsParams.filter}"`
      : "🔍"

    const searchText = item.options?.withSearch
      ? (item.name ? ", " : "") + filterValue
      : ""

    return item.name || searchText
      ? ReplyMarkup.escapeForParseModeV2(
          toFirstCapitalLetter(item.name) + searchText + ":"
        )
      : ""
  }

  getItemContent(item: MenuBlockItemsProps = this.current) {
    const heading = this.getItemHeading(item)
    const itemContent = heading ? [heading] : []

    if (item.content) {
      itemContent.push(
        typeof item.content === "string"
          ? item.content
          : item.content(...(item.props || []))
      )
    } else if (!(this.currentItems.length || this.current.conversation)) {
      itemContent.push("*ПУСТО*")
    }

    return itemContent
  }

  async printItemContent(itemContent: Array<string> = this.getItemContent()) {
    if (itemContent.length) {
      for (let i = 0; i < itemContent.length; i++) {
        await this.ctx.reply(itemContent[i], ReplyMarkup.parseModeV2)
      }
    }
  }

  async showCurrentItems(includeRoot = false) {
    const itemContent = this.getItemContent()
    const keyboard = await this.getCurrentKeyboard(includeRoot)
    if (
      this.itemsParams.filter &&
      !this.visibleItems.length &&
      (includeRoot || isCourseQueue(this.current.submenu))
    )
      itemContent.push(
        ReplyMarkup.escapeForParseModeV2("По этому запросу ничего не найдено.")
      )
    const privateContent = this.current.privateContent
    const singleMessage =
      this.current.singleMessage ||
      privateContent ||
      isCourseQueue(this.current.submenu)
    const replyContentWithButtons = singleMessage
      ? itemContent.join(
          this.current.submenu === SUBMENU_TYPES.COURSE_CARD
            ? ReplyMarkup.doubleNewLine
            : "\n"
        )
      : itemContent.pop() || ReplyMarkup.escapeForParseModeV2("[ ... ]")
    if (!singleMessage) await this.printItemContent(itemContent)
    const navigationMarkup = {
      ...ReplyMarkup.keyboard(keyboard),
      ...ReplyMarkup.oneTime,
    }
    const contentLink = privateContent ? this.current.contentLink : undefined
    if (this.current.separateRequest) {
      const parts = splitRequest(this.current.separateRequest)
      for (const [index, part] of parts.entries()) {
        const label =
          parts.length === 1
            ? "Запрос:"
            : `Запрос · ${index + 1} из ${parts.length}`
        throwIfUpdateReleased(this.ctx)
        await this.ctx.reply(label + "\n" + part)
      }
    }
    if (this.current.submenu === SUBMENU_TYPES.COURSE_CARD)
      throwIfUpdateReleased(this.ctx)
    const message = await this.ctx.reply(replyContentWithButtons, {
      ...(contentLink
        ? {
            reply_markup: new InlineKeyboard().url(
              contentLink.text,
              contentLink.url
            ),
          }
        : navigationMarkup),
      ...ReplyMarkup.parseModeV2,
    })
    if (privateContent) {
      await this.conversation.external(() => {
        trackCourseDetailMessage(
          this.ctx,
          message.message_id,
          this.current.retainedContent
        )
      })
    }
    if (contentLink) {
      throwIfUpdateReleased(this.ctx)
      await this.ctx.reply("Действия с заявкой", navigationMarkup)
    }
  }

  private async readMenuInput() {
    const previous = this.ctx
    this.ctx = await this.conversation.waitFor("message:text")
    const messageId = this.current.privateContent
      ? await this.conversation.external(
          () => this.ctx.session.courseDetailMessageId
        )
      : undefined
    if (messageId !== undefined) {
      await this.conversation.external(() =>
        this.ctx.closeTrackedCourseDetail?.(
          messageId,
          this.current.retainedContent
        )
      )
    }
    return this.ctx.from?.id === previous.from?.id &&
      this.ctx.chat?.id === previous.chat?.id
      ? this.ctx.msg?.text ?? ""
      : ""
  }

  async choose(authorize: (ctx: MyContext) => boolean) {
    for (;;) {
      if (!authorize(this.ctx)) return { ctx: this.ctx, action: undefined }
      await this.showCurrentItems(true)
      const text = await this.readMenuInput()
      if (!authorize(this.ctx)) return { ctx: this.ctx, action: undefined }
      if (text === ACTION_BUTTON_TEXTS.BACK)
        return { ctx: this.ctx, action: "back" }
      if (text === ACTION_BUTTON_TEXTS.MAIN_MENU)
        return { ctx: this.ctx, action: "root" }
      const key = this.getKeyByName(text)
      if (key) return { ctx: this.ctx, action: key }
      this.makeAction(text)
    }
  }

  async show(itemKey?: string) {
    const deepLink = await this.conversation.external(() => {
      const link = this.ctx.session.menuDeepLink
      delete this.ctx.session.menuDeepLink
      return link
    })

    if (!itemKey && deepLink && "reminder" in deepLink) {
      const link = deepLink.reminder
      const scope =
        link.route === "p"
          ? SUBMENU_TYPES.PSYCHOLOGIST_THERAPY_REQUESTS
          : SUBMENU_TYPES.ALL_THERAPY_REQUESTS
      const parent = this.findItem(
        link.route === "p"
          ? MENU_ITEM_TYPES.THERAPY_REQUESTS_NEW
          : MENU_ITEM_TYPES.ALL_THERAPY_REQUESTS_ATTENTION
      )
      if (!parent || !canReadCourseQueue(this.ctx, scope)) {
        await this.ctx.reply("Карточка недоступна. Откройте список заново.")
        return
      }
      const result = await safeCourseExternal(
        this.conversation,
        "read",
        async (): Promise<CourseSelection | null> => {
          const detail = await getReminderTherapyRequest(this.ctx, link)
          if (detail.caseCode !== undefined) return null
          return {
            scope,
            id: detail._id,
            ownerId: idOrNull(detail.psychologistId),
            linkedId: idOrNull(detail.clientEntryId),
            userId: null,
            status: detail.status,
            version: detail.expectedVersion,
            assignmentRevision: detail.assignmentRevision,
            ...(link.route === "m" && detail.management
              ? { management: detail.management }
              : {}),
            ...(link.route === "p" && detail.handoffSelection
              ? { handoff: detail.handoffSelection }
              : {}),
          }
        }
      )
      if (result.kind !== "success" || !result.value) {
        await this.ctx.reply("Карточка недоступна. Откройте список заново.")
        return
      }
      this.setCurrent(
        MenuBlock.getPreparedMenu(
          courseCardMenuItem("Заявка", result.value),
          parent
        )
      )
    } else if (!itemKey && deepLink && "requestCard" in deepLink) {
      const scope = SUBMENU_TYPES.PSYCHOLOGIST_THERAPY_REQUESTS
      const parent = this.findItem(MENU_ITEM_TYPES.THERAPY_REQUESTS_NEW)
      const owner = idOrNull(this.ctx.session.psychologist?._id)
      if (!parent || !owner || !canReadCourseQueue(this.ctx, scope)) {
        await this.ctx.reply("Доступ к разделу или карточке ограничен.")
        return
      }
      const { requestId, revision } = deepLink.requestCard
      this.setCurrent(
        MenuBlock.getPreparedMenu(
          courseCardMenuItem("Заявка на консультацию", {
            scope,
            id: requestId,
            ownerId: owner,
            linkedId: null,
            userId: null,
            status: "pending",
            handoff: { owner, revision },
          }),
          parent
        )
      )
    } else {
      const section = deepLink && "goTo" in deepLink ? deepLink.goTo : undefined
      this.selectItem(itemKey || section, true)
    }

    let keepGoing = true
    let attentionChecked = false
    do {
      if (this.current.conversation) {
        try {
          if (!this.current.privateContent) await this.printItemContent()
          const botConversation = BotConversations.getByName(
            this.current.conversation
          )
          if (botConversation) {
            // NOTICE: fall inside a conversation
            if (await this.showConversation(botConversation)) return
          }
        } catch (e) {
          this.conversation.log(BOT_ERRORS.CONVERSATION, getSafeErrorDetails(e))
          this.selectParent()
        }
      }

      // A server without this HTTP resource keeps the original request menu.
      // Record only support, never a row. Opening the queue always reads it again.
      if (
        !attentionChecked &&
        this.current.key === MENU_ITEM_TYPES.ALL_THERAPY_REQUESTS &&
        this.currentItems.some(
          (item) => item.key === MENU_ITEM_TYPES.ALL_THERAPY_REQUESTS_ATTENTION
        ) &&
        canReadCourseQueue(this.ctx, SUBMENU_TYPES.ALL_THERAPY_REQUESTS)
      ) {
        const probe = await safeCourseExternal(
          this.conversation,
          "read",
          async () => {
            await getAttentionRequests(this.ctx, true)
            return true
          }
        )
        attentionChecked = true
        if (probe.kind === "notFound") {
          this.currentItems = this.currentItems.filter(
            (item) =>
              item.key !== MENU_ITEM_TYPES.ALL_THERAPY_REQUESTS_ATTENTION
          )
        }
      }

      // NOTICE: load currentItems if they were not preloaded
      if (
        this.current.submenu &&
        !(this.current.submenuPreloaded && this.currentItems.length)
      ) {
        const loaderMsg = await this.ctx.reply("⏳ Загрузка...")
        try {
          await this.loadSubmenuItems(this.current)
        } catch (e) {
          this.conversation.log(BOT_ERRORS.REQUEST, getSafeErrorDetails(e))
          await this.ctx.reply("❌ Ошибка загрузки. Попробуйте позже.")
        } finally {
          await this.ctx.api.deleteMessage(
            loaderMsg.chat.id,
            loaderMsg.message_id
          )
        }
      }

      if (
        this.currentItems.length ||
        this.current.singleMessage ||
        this.current.privateContent ||
        isCourseQueue(this.current.submenu)
      ) {
        await this.showCurrentItems()
      } else {
        if (this.current.parent) {
          await this.printItemContent()
          this.selectParent()
          continue
        } else {
          keepGoing = false
          break
        }
      }

      if (process.env.NODE_ENV === "dev") {
        this.printMenuStructure()
      }

      this.makeAction(await this.readMenuInput())
    } while (keepGoing)
  }

  printMenuStructure(curItem: MenuBlockItemsProps = this.menu, depth = 0) {
    if (depth === 0) {
      this.conversation.log(
        "\r\n-------------------------------------------------------------\r\n"
      )
    }
    const isCurrent =
      curItem.key === this.current.key &&
      curItem.parent?.key === this.current.parent?.key
    const tab = isCurrent ? "---" : "   "

    this.conversation.log(
      new Array(depth).fill(tab).join("") +
        ` ${curItem.name} {${curItem.key}} [${(curItem.roles || []).join(
          ", "
        )}] <= ${curItem.parent ? curItem.parent.name : "*"}`
    )

    if (isCourseQueue(curItem.submenu) || curItem.privateContent) return

    if (curItem.items?.length) {
      curItem.items.forEach((item) => {
        this.printMenuStructure(item, depth + 1)
      })
    } else if (curItem.submenu) {
      this.conversation.log(
        `${new Array(depth + 1).fill(tab).join("")} [...${curItem.submenu}] `
      )
    }
  }

  private async showConversation(botConversation: BotConversation) {
    const props = this.current.props || []

    const conversationResult = (await botConversation.getConversation(...props)(
      this.conversation,
      this.ctx
    )) as ConversationResult | undefined

    if (conversationResult?.closeMenu) return true
    if (conversationResult) {
      if (conversationResult.ctx) this.ctx = conversationResult.ctx
      if (conversationResult.screen) {
        const parent = conversationResult.screenParent
          ? this.findItem(conversationResult.screenParent, this.menu)
          : this.current.parent
        this.setCurrent(
          MenuBlock.getPreparedMenu(
            conversationResult.screen,
            parent ?? this.menu
          )
        )
        return
      }
      // FIXME: -------------------------- Might need to be removed:start --------------------------------- //
      // if (conversationResult.current) {
      //   Object.assign(this.current, conversationResult.current)
      //   this.conversation.log("UPDATE_CURRENT", this.current)
      // }

      // if (conversationResult.currentProps) {
      //   this.conversation.log("UPDATE_CURRENT_PROPS:before", this.current)
      //   this.current = this.updateItemByProps(
      //     this.current,
      //     conversationResult.currentProps
      //   )
      //   this.conversation.log("UPDATE_CURRENT_PROPS:after", this.current)
      // }

      // if (this.current.parent) {
      //   if (conversationResult.parent) {
      //     this.conversation.log("UPDATE_PARENT:before", this.current.parent)
      //     Object.assign(this.current.parent, conversationResult.parent)
      //     this.conversation.log("UPDATE_PARENT:after", this.current.parent)
      //   }

      //   if (conversationResult.parentProps) {
      //     this.conversation.log(
      //       "UPDATE_PARENT_PROPS:before",
      //       this.current.parent
      //     )

      //     // NOTICE: something going wrong after assign NAME prop
      //     // conversation stuck on waitFor step and nothing happens
      //     Object.assign(this.current.parent, {
      //       ...this.updateItemByProps(
      //         this.current.parent,
      //         conversationResult.parentProps
      //       ),
      //     })

      //     this.conversation.log(
      //       "UPDATE_PARENT_PROPS:after",
      //       this.current.parent
      //     )
      //   }
      // }
      // -------------------------- Might need to be removed:end --------------------------------- //

      if (conversationResult.stepsBack) {
        const item = this.getItemOnStepsBack(conversationResult.stepsBack)
        if (item) {
          this.setCurrent(item)
          return
        }
      } else if (conversationResult.goTo) {
        this.selectItem(
          conversationResult.goTo,
          conversationResult.goToFromTheTop,
          conversationResult.goToDirection
        )
        return
      }
    }

    this.selectParent()
  }

  // FIXME: -------------------------- Might need to be removed:start --------------------------------- //
  // private updateItemByProps(item: MenuBlockItemsProps, props: Array<unknown>) {
  //   if (item.parent?.submenu) {
  //     this.getSubmenuItem(item.parent.submenu, props)
  //   } else {
  //     return { ...item, props }
  //   }
  // }

  // private getSubmenuItem(
  //   submenuType: SUBMENU_TYPES,
  //   props: Array<unknown> = []
  // ): PartialMenuBlockItemsProps {
  //   switch (submenuType) {
  //     case SUBMENU_TYPES.ALL_USERS:
  //       return getUserMenuItem(...(props as [UserDto]))

  //     case SUBMENU_TYPES.PSYCHOLOGIST_CLIENTS:
  //       return getClientMenuItem(
  //         ...(props as [ClientDto, Array<TherapySessionDto>])
  //       )
  //     case SUBMENU_TYPES.PSYCHOLOGIST_CLIENT_THERAPY_SESSIONS:
  //       return getTherapySessionMenuItem(
  //         ...(props as [ClientDto, TherapySessionDto])
  //       )

  //     case SUBMENU_TYPES.ALL_THERAPY_REQUESTS:
  //       return getTherapyRequestMenuItem(...(props as [TherapyRequestDto]))

  //     case SUBMENU_TYPES.PSYCHOLOGIST_THERAPY_REQUESTS:
  //       return getPsychologistTherapyRequestMenuItem(
  //         ...(props as [TherapyRequestDto])
  //       )
  //   }
  // }
  // -------------------------- Might need to be removed:end --------------------------------- //

  getItemOnStepsBack(
    steps = 1,
    item: MenuBlockItemsProps = this.current
  ): MenuBlockItemsProps | undefined {
    if (steps > 0) {
      return item.parent
        ? this.getItemOnStepsBack(steps - 1, item.parent)
        : undefined
    } else {
      return item
    }
  }

  getKeyByName(itemName?: string): string | undefined {
    return itemName
      ? this.visibleItems.find((item) => item.text === itemName)?.key
      : undefined
  }

  selectRoot() {
    return this.selectItem(undefined, true)
  }

  selectParent() {
    if (this.current.parent) {
      this.selectItem(this.current.parent.key, false, "up")
    } else {
      this.selectRoot()
    }
  }

  selectByText(text: string) {
    const key = this.getKeyByName(text)
    if (!key) {
      if (text && this.currentOptions.withSearch) {
        this.itemsParams.filter = text
        this.itemsParams.pageNumber = 0
      }
    } else {
      this.selectItem(key)
    }
  }

  selectItem(
    itemKey?: string,
    fromTheTop = false,
    direction: "up" | "down" = "down"
  ) {
    const resultDirection = fromTheTop ? "down" : direction
    const item = fromTheTop ? this.menu : this.current

    const result = this.findItem(itemKey, item, resultDirection)

    this.setCurrent(result ?? this.menu)
  }

  private setCurrent(item: MenuBlockItemsProps) {
    this.current = item
    this.visibleItems = []

    this.setDefaultItemsParams()
  }

  nextPage() {
    this.itemsParams.pageNumber =
      this.itemsParams.pageNumber < this.itemsParams.pagesCount - 1
        ? this.itemsParams.pageNumber + 1
        : this.itemsParams.pagesCount - 1
  }

  prevPage() {
    this.itemsParams.pageNumber =
      this.itemsParams.pageNumber > 0 ? this.itemsParams.pageNumber - 1 : 0
  }

  async getCurrentKeyboard(includeRoot = false): Promise<Keyboard> {
    const availableItems = []
    for (let i = 0; i < this.currentItems.length; i++) {
      const item = this.currentItems[i]
      if (item.submenu && item.submenuPreloaded) {
        await this.loadSubmenuItems(item)

        if (!item.items?.length) {
          continue
        }
      }

      if (
        (item.searchText ?? item.name)
          .toLowerCase()
          .includes(this.itemsParams.filter.toLowerCase())
      ) {
        availableItems.push(item)
      }
    }

    this.updatePaginationParams(availableItems.length)

    this.visibleItems = visiblePage(
      availableItems,
      this.itemsParams.pageNumber,
      this.currentOptions.maxItemsOnScreen
    )
    const keyboard = new Keyboard(
      this.visibleItems.map(({ text }) => [{ text }])
    ).toFlowed(this.currentOptions.columns)

    return this.navigationKeyboard(includeRoot)
      .append(this.filterKeyboard)
      .append(keyboard)
      .append(this.paginationKeyboard)
  }
}
