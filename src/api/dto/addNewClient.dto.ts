import type { ContactDto } from "@/common/dto/contact.dto"

export type AddNewClientDto = {
  name: string
  descr?: string
  operationId?: string
  contacts?: ContactDto[]
  therapyRequest?: string
}
