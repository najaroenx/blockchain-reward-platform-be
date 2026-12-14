import { Subject } from '../../domain/subject';

export const TOKEN_SIGNER = Symbol('TOKEN_SIGNER');

export interface TokenSignerPort {
  sign(
    subject: Subject,
    sessionId: string,
    expiresInSeconds: number,
  ): Promise<string>;
}
