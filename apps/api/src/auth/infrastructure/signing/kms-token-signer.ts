import { KMSClient, SignCommand } from '@aws-sdk/client-kms';
import { TokenSignerPort } from '../../application/ports/token-signer.port';
import { Subject } from '../../domain/subject';
import { derToRaw, signToken, TokenBinding } from './jwt';

/**
 * Production signer: an asymmetric ECC_NIST_P256 KMS key. The private key
 * never leaves KMS. Deliberately a different key from the worker's
 * KMS_KEY_ARN (transaction signing); see FORBIDDEN_FOR_API in libs/config.
 *
 * Uses MessageType: 'RAW' so KMS hashes the signing input itself — same as
 * the local-PEM signer's createSign('SHA256'). (MessageType: 'DIGEST' would
 * require pre-hashing client-side, but Node has no public API for a true
 * raw/no-rehash ECDSA sign over an already-computed digest, so 'RAW' is both
 * simpler and the only option Node can produce a matching verification for.)
 */
export class KmsTokenSigner implements TokenSignerPort {
  constructor(
    private readonly client: KMSClient,
    private readonly keyId: string,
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
      async (signingInput) => {
        const result = await this.client.send(
          new SignCommand({
            KeyId: this.keyId,
            Message: signingInput,
            MessageType: 'RAW',
            SigningAlgorithm: 'ECDSA_SHA_256',
          }),
        );
        if (!result.Signature) {
          throw new Error('KMS did not return a signature');
        }
        return derToRaw(Buffer.from(result.Signature));
      },
      this.binding,
    );
  }
}
