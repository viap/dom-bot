import { getLocalDateString } from "@/common/utils/getLocalDateString"
import { SavedTherapySessionDto } from "@/common/dto/therapySession.dto"
import { getTextOfData } from "@/common/utils/getTextOfData"

export function getTextOfTherapySession(
  session: Pick<
    SavedTherapySessionDto,
    "descr" | "duration" | "price" | "commission"
  > & { dateTime: number | null },
  title = "",
  separator?: string
): string {
  const date = new Date(session.dateTime ?? NaN)
  return getTextOfData(
    title,
    {
      descr: session.descr,
      date: Number.isFinite(date.getTime())
        ? getLocalDateString(date.toISOString())
        : "не указана",
      duration: session.duration,
      price: [session.price.value, session.price.currency].join(" "),
      commission: session.commission
        ? [session.commission.value, session.price.currency].join(" ")
        : "",
    },
    {
      descr: "описание",
      date: "дата",
      duration: "продолжительность",
      price: "цена",
      commission: "комиссия",
    },
    separator
  )
}
