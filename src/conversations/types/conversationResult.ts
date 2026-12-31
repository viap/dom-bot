import { MENU_ITEM_TYPES } from "@/components/MenuBlock/enums/menuItemTypes"
import {
  MenuBlockItemsProps,
  PartialMenuBlockItemsProps,
} from "@/components/MenuBlock/types/menuBlockItemsProps"
import type { MyContext } from "@/common/types/myContext"

export type ConversationResult = {
  screen?: PartialMenuBlockItemsProps
  screenParent?: MENU_ITEM_TYPES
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
