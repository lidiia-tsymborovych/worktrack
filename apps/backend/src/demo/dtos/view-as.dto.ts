import { IsEnum } from 'class-validator';

import { UserRole } from 'src/users/enums/user-role.enum';

export class ViewAsPayload {
  @IsEnum(UserRole)
  role!: UserRole;
}
