import type { SessionAmount } from "@/common/dto/course.dto"

export type AddTherapySessionDto = {
  dateTime?: number
  clientEntryId?: string
  psychologist: string
  client: string
  therapyRequest?: string
  duration: number
  price: SessionAmount
  commission?: SessionAmount
  descr?: string
}
