import { createPrivateKey, createPublicKey, KeyObject } from 'node:crypto';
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
import { PublicJwk, toPublicJwk } from './jwk.util';
import { KmsTokenSigner } from './kms-token-signer';
import { LocalPemTokenSigner } from './local-pem-token-signer';
import { Es256TokenVerifier } from './token-verifier';
import {
  fetchVaultTransitPublicKeys,
  VaultTransitTokenSigner,
} from './vault-transit-token-signer';

export const PUBLIC_JWKS = Symbol('PUBLIC_JWKS');

const SIGNING_ADAPTERS = Symbol('SIGNING_ADAPTERS');

export interface SigningAdapters {
  readonly signer: TokenSignerPort;
  readonly verifier: TokenVerifierPort;
  readonly publicJwks: readonly PublicJwk[];
}

/**
 * Selects Vault Transit, AWS KMS, or local PEM at startup and computes the
 * RFC 7638 JWK snapshot once so verification and JWKS reads make zero
 * external network calls per request.
 */
export async function buildSigningAdapters(
  config: ConfigService,
): Promise<SigningAdapters> {
  const binding = config.authTokenBinding;
  if (config.environment === 'production') {
    if (!binding) {
      throw new Error(
        'AUTH_JWT_ISSUER and AUTH_JWT_AUDIENCE are required in production',
      );
    }
    if (config.authSigningPrivateKeyPem) {
      throw new Error(
        'AUTH_SIGNING_PRIVATE_KEY_PEM must not be set in production',
      );
    }
  }

  const vaultTransit = config.authVaultTransit;
  if (vaultTransit) {
    const { signingVersion, publicKey, jwk } =
      await fetchVaultTransitPublicKeys(vaultTransit);
    return {
      signer: new VaultTransitTokenSigner(
        vaultTransit,
        signingVersion,
        jwk.kid,
        binding,
      ),
      verifier: new Es256TokenVerifier(publicKey, binding),
      publicJwks: Object.freeze([jwk]),
    };
  }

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
    let publicKey: KeyObject;
    try {
      publicKey = createPublicKey({
        key: Buffer.from(publicKeyResult.PublicKey),
        format: 'der',
        type: 'spki',
      });
    } catch {
      throw new Error('JWT signing requires an EC P-256 key');
    }
    const jwk = toPublicJwk(publicKey);
    return {
      signer: new KmsTokenSigner(client, keyId, jwk.kid, binding),
      verifier: new Es256TokenVerifier(publicKey, binding),
      publicJwks: Object.freeze([jwk]),
    };
  }

  const pem = config.authSigningPrivateKeyPem;
  if (!pem) {
    throw new Error('AUTH_SIGNING_PRIVATE_KEY_PEM missing outside production');
  }
  let privateKey: KeyObject;
  let publicKey: KeyObject;
  try {
    privateKey = createPrivateKey(pem);
    publicKey = createPublicKey(privateKey);
  } catch {
    throw new Error('JWT signing requires an EC P-256 key');
  }
  const jwk = toPublicJwk(publicKey);
  return {
    signer: new LocalPemTokenSigner(privateKey, binding, jwk.kid),
    verifier: new Es256TokenVerifier(publicKey, binding),
    publicJwks: Object.freeze([jwk]),
  };
}

const signingAdaptersProvider: Provider = {
  provide: SIGNING_ADAPTERS,
  useFactory: buildSigningAdapters,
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

const publicJwksProvider: Provider = {
  provide: PUBLIC_JWKS,
  useFactory: (adapters: SigningAdapters) => adapters.publicJwks,
  inject: [SIGNING_ADAPTERS],
};

export const tokenSigningProviders: Provider[] = [
  signingAdaptersProvider,
  tokenSignerProvider,
  tokenVerifierProvider,
  publicJwksProvider,
];
