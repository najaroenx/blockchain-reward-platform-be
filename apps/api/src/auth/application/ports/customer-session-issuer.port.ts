import { Subject } from '../../domain/subject';

export const CUSTOMER_SESSION_ISSUER = Symbol('CUSTOMER_SESSION_ISSUER');

export interface IssueCustomerSessionInput {
  readonly customerId: string;
  readonly ipHash: Buffer;
  readonly userAgentHash?: Buffer | null;
}

export interface IssuedCustomerSession {
  readonly sessionId: string;
  readonly subject: Subject;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresIn: number;
}

export interface CustomerSessionIssuerPort {
  issueCustomerSession(
    input: IssueCustomerSessionInput,
    transactionManager?: unknown,
  ): Promise<IssuedCustomerSession>;
}
