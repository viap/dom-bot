import type { AssignmentSelection } from "@/common/dto/therapyRequest.dto"
import { ContactDto } from "@/common/dto/contact.dto"

export type UpdateTherapyRequestDto = Partial<AssignmentSelection> & {
  name?: string
  psychologist?: string
  user?: string
  descr?: string
  contacts?: Array<ContactDto>
}
