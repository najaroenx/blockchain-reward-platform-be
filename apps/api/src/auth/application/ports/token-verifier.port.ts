import { Subject } from '../../domain/subject';

export const TOKEN_VERIFIER = Symbol('TOKEN_VERIFIER');

export interface VerifiedToken {
  readonly subject: Subject;
  readonly sessionId: string;
}

export interface TokenVerifierPort {
  verify(accessToken: string): Promise<VerifiedToken>;
}
