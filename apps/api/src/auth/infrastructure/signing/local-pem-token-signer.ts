import { createPublicKey, createSign, KeyObject } from 'node:crypto';
import { TokenSignerPort } from '../../application/ports/token-signer.port';
import { Subject } from '../../domain/subject';
import { toPublicJwk } from './jwk.util';
import { signToken, TokenBinding } from './jwt';

/** Dev/test signer: an EC P-256 private key held locally, not in KMS or Vault. */
export class LocalPemTokenSigner implements TokenSignerPort {
  private readonly kid: string;

  constructor(
    private readonly privateKey: KeyObject,
    private readonly binding?: TokenBinding,
    kid?: string,
  ) {
    this.kid = kid ?? toPublicJwk(createPublicKey(privateKey)).kid;
  }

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
      this.kid,
    );
  }
}
