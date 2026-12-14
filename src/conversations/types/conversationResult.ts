import { MENU_ITEM_TYPES } from "@/components/MenuBlock/enums/menuItemTypes"
import { MenuBlockItemsProps } from "@/components/MenuBlock/types/menuBlockItemsProps"
import type { MyContext } from "@/common/types/myContext"

export type ConversationResult = {
  closeMenu?: boolean
  ctx?: MyContext
  stepsBack?: number
  // ---
  goTo?: MENU_ITEM_TYPES | string
  goToFromTheTop?: boolean
  goToDirection?: "up" | "down"
  // ---
  parent?: MenuBlockItemsProps
  current?: MenuBlockItemsProps
  parentProps?: Array<unknown>
  currentProps?: Array<unknown>
}
