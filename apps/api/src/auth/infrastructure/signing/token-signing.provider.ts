import { createPrivateKey, createPublicKey } from 'node:crypto';
import { Provider } from '@nestjs/common';
import { GetPublicKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { ConfigService } from '@app/config';
import {
  TOKEN_SIGNER,
  TokenSignerPort,
} from '../../application/ports/token-signer.port';
import {
  TOKEN_VERIFIER,
  TokenVerifierPort,
} from '../../application/ports/token-verifier.port';
import { KmsTokenSigner } from './kms-token-signer';
import { LocalPemTokenSigner } from './local-pem-token-signer';
import { Es256TokenVerifier } from './token-verifier';

const SIGNING_ADAPTERS = Symbol('SIGNING_ADAPTERS');

interface SigningAdapters {
  readonly signer: TokenSignerPort;
  readonly verifier: TokenVerifierPort;
}

/**
 * Selects the production (KMS) or dev/test (local PEM) adapter pair. Both
 * share the same Es256TokenVerifier — verification never needs KMS, only
 * the public key, which is why the KMS branch fetches it once at startup
 * via GetPublicKey rather than calling KMS on every request.
 */
async function buildAdapters(config: ConfigService): Promise<SigningAdapters> {
  const binding = config.authTokenBinding;
  if (config.environment === 'production') {
    const keyId = config.authSigningKeyId;
    const region = config.authSigningKmsRegion;
    if (!keyId || !region) {
      throw new Error(
        'AUTH_SIGNING_KEY_ID/AUTH_SIGNING_KMS_REGION missing in production',
      );
    }
    const client = new KMSClient({ region });
    const publicKeyResult = await client.send(
      new GetPublicKeyCommand({ KeyId: keyId }),
    );
    if (!publicKeyResult.PublicKey) {
      throw new Error(
        'KMS did not return a public key for AUTH_SIGNING_KEY_ID',
      );
    }
    const publicKey = createPublicKey({
      key: Buffer.from(publicKeyResult.PublicKey),
      format: 'der',
      type: 'spki',
    });
    return {
      signer: new KmsTokenSigner(client, keyId, binding),
      verifier: new Es256TokenVerifier(publicKey, binding),
    };
  }

  const pem = config.authSigningPrivateKeyPem;
  if (!pem) {
    throw new Error('AUTH_SIGNING_PRIVATE_KEY_PEM missing outside production');
  }
  const privateKey = createPrivateKey(pem);
  const publicKey = createPublicKey(privateKey);
  return {
    signer: new LocalPemTokenSigner(privateKey, binding),
    verifier: new Es256TokenVerifier(publicKey, binding),
  };
}

const signingAdaptersProvider: Provider = {
  provide: SIGNING_ADAPTERS,
  useFactory: buildAdapters,
  inject: [ConfigService],
};

const tokenSignerProvider: Provider = {
  provide: TOKEN_SIGNER,
  useFactory: (adapters: SigningAdapters) => adapters.signer,
  inject: [SIGNING_ADAPTERS],
};

const tokenVerifierProvider: Provider = {
  provide: TOKEN_VERIFIER,
  useFactory: (adapters: SigningAdapters) => adapters.verifier,
  inject: [SIGNING_ADAPTERS],
};

export const tokenSigningProviders: Provider[] = [
  signingAdaptersProvider,
  tokenSignerProvider,
  tokenVerifierProvider,
];
