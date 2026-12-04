import { ACTION_BUTTON_TEXTS } from "@/common/enums/actionButtonTexts"
import { isPaginationButtonText } from "@/components/MenuBlock/utils/getPaginationButtons"

const navigationLabels: readonly string[] = [
  ACTION_BUTTON_TEXTS.BACK,
  ACTION_BUTTON_TEXTS.MAIN_MENU,
  ACTION_BUTTON_TEXTS.REJECT,
  ACTION_BUTTON_TEXTS.SEARCH_CLEAN,
]

export function courseSelectionLabel(name: string) {
  const collidesWithKeyboard =
    navigationLabels.includes(name) ||
    name === "Отдельный курс" ||
    isPaginationButtonText(name) ||
    / · № \d+$/.test(name)
  return collidesWithKeyboard ? name + " · карточка" : name
}

export function distinctCourseLabels(
  entries: readonly {
    id?: string | null
    label: string
    detailedLabel?: string
  }[]
) {
  const counts = new Map<string, number>()
  for (const { label } of entries)
    counts.set(label, (counts.get(label) ?? 0) + 1)
  const labels = entries.map(({ label, detailedLabel }) =>
    courseSelectionLabel(
      counts.get(label) === 1 ? label : detailedLabel ?? label
    )
  )

  const matching = new Map<string, number[]>()
  labels.forEach((label, index) => {
    const indexes = matching.get(label) ?? []
    indexes.push(index)
    matching.set(label, indexes)
  })

  for (const [label, indexes] of matching) {
    if (indexes.length < 2) continue
    // Number before filtering or pagination, with the exact IDs as a stable sort key.
    indexes.sort((a, b) =>
      (entries[a].id ?? "").localeCompare(entries[b].id ?? "")
    )
    indexes.forEach((index, order) => {
      labels[index] = label + " · № " + (order + 1)
    })
  }
  return labels
}
