import { Subject } from '../../domain/subject';

export interface LoginResult {
  readonly subject: Subject;
  readonly merchantStatus: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
}
