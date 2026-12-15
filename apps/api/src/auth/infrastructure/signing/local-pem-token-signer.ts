import { createSign, KeyObject } from 'node:crypto';
import { TokenSignerPort } from '../../application/ports/token-signer.port';
import { Subject } from '../../domain/subject';
import { signToken, TokenBinding } from './jwt';

/** Dev/test signer: an EC P-256 private key held on disk, not in KMS. */
export class LocalPemTokenSigner implements TokenSignerPort {
  constructor(
    private readonly privateKey: KeyObject,
    private readonly binding?: TokenBinding,
  ) {}

  async sign(
    subject: Subject,
    sessionId: string,
    expiresInSeconds: number,
  ): Promise<string> {
    return signToken(
      subject,
      sessionId,
      expiresInSeconds,
      (signingInput) => {
        const signer = createSign('SHA256');
        signer.update(signingInput);
        signer.end();
        return Promise.resolve(
          signer.sign({ key: this.privateKey, dsaEncoding: 'ieee-p1363' }),
        );
      },
      this.binding,
    );
  }
}
