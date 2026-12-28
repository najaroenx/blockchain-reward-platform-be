import { KMSClient, SignCommand } from '@aws-sdk/client-kms';
import { TokenSignerPort } from '../../application/ports/token-signer.port';
import { Subject } from '../../domain/subject';
import { derToRaw, signToken, TokenBinding } from './jwt';

/**
 * Production signer: an asymmetric ECC_NIST_P256 KMS key. The private key
 * never leaves KMS. Deliberately a different key from the worker's
 * KMS_KEY_ARN (transaction signing); see FORBIDDEN_FOR_API in libs/config.
 *
 * Uses MessageType: 'RAW' so KMS hashes the signing input itself, matching
 * Node's createVerify('SHA256').
 */
export class KmsTokenSigner implements TokenSignerPort {
  constructor(
    private readonly client: KMSClient,
    private readonly keyId: string,
    private readonly kid: string,
    private readonly binding?: TokenBinding,
  ) {
    if (!kid) {
      throw new Error('KmsTokenSigner requires a non-empty kid');
    }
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
      this.kid,
    );
  }
}
