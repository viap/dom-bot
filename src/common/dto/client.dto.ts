import { TherapyRequestDto } from "./therapyRequest.dto"
import { UserDto } from "./user.dto"

export type ClientDto = {
  user: UserDto
  descr: string
  therapyRequest?:
    | (Omit<TherapyRequestDto, "psychologist" | "user"> & {
        psychologist?: string | null
        user?: string | null
        clientEntryId?: string | null
      })
    | null
}
