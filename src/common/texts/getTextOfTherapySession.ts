import { getLocalDateString } from "@/common/utils/getLocalDateString"
import { SavedTherapySessionDto } from "@/common/dto/therapySession.dto"
import { getTextOfData } from "@/common/utils/getTextOfData"

export function getTextOfTherapySession(
  session: Pick<
    SavedTherapySessionDto,
    "descr" | "dateTime" | "duration" | "price" | "commission"
  >,
  title = "",
  separator?: string
): string {
  return getTextOfData(
    title,
    {
      descr: session.descr,
      date: getLocalDateString(session.dateTime),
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
