import { ACTION_BUTTON_TEXTS } from "@/common/enums/actionButtonTexts"
import { MenuBlockItemsParams } from "../types/menuBlockItemsParams"

const previousPrefix = `${ACTION_BUTTON_TEXTS.PREV} `
const nextSuffix = ` ${ACTION_BUTTON_TEXTS.NEXT}`

export function getPrevButtonText({
  pageNumber,
}: MenuBlockItemsParams): string {
  const withPostfix = pageNumber > 0

  if (!withPostfix) {
    return ACTION_BUTTON_TEXTS.PREV
  }

  return previousPrefix + pageNumber
}

export function getNextButtonText({
  pageNumber,
  pagesCount,
}: MenuBlockItemsParams): string {
  const withPrefix = pageNumber < pagesCount - 1

  if (!withPrefix) {
    return ACTION_BUTTON_TEXTS.NEXT
  }

  const nextPageNumber = pageNumber + 1
  const prefix =
    pagesCount - nextPageNumber >= 2
      ? `[${nextPageNumber + 1}..${pagesCount}]`
      : nextPageNumber + 1

  return prefix + nextSuffix
}

export function isPaginationButtonText(text: string): boolean {
  if (text === ACTION_BUTTON_TEXTS.PREV || text === ACTION_BUTTON_TEXTS.NEXT)
    return true
  if (text.startsWith(previousPrefix))
    return /^\d+$/.test(text.slice(previousPrefix.length))
  return (
    text.endsWith(nextSuffix) &&
    /^(?:\d+|\[\d+\.\.\d+\])$/.test(text.slice(0, -nextSuffix.length))
  )
}
