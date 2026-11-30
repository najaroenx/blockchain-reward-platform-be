import { Subject } from '../../domain/subject';

export interface RefreshResult {
  readonly subject: Subject;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
}
