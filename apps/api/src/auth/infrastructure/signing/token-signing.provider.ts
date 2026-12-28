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
import {
  PUBLIC_JWKS,
  PublicJwk,
} from '../../application/ports/public-jwks.port';
import { toPublicJwk } from './jwk.util';
import { KmsTokenSigner } from './kms-token-signer';
import { LocalPemTokenSigner } from './local-pem-token-signer';
import { Es256TokenVerifier } from './token-verifier';
import {
  fetchVaultTransitPublicKeys,
  VaultFetch,
  VaultTransitTokenSigner,
} from './vault-transit-token-signer';

const SIGNING_ADAPTERS = Symbol('SIGNING_ADAPTERS');

export interface SigningAdapters {
  readonly signer: TokenSignerPort;
  readonly verifier: TokenVerifierPort;
  readonly publicJwks: readonly PublicJwk[];
}

export interface SigningAdapterDeps {
  readonly kmsClientFactory?: (region: string) => KMSClient;
  readonly vaultFetch?: VaultFetch;
}

interface LoadedPublicKey {
  readonly publicKey: KeyObject;
  readonly jwk: PublicJwk;
}

function dedupeByKid(entries: readonly LoadedPublicKey[]): {
  readonly publicKeys: readonly KeyObject[];
  readonly publicJwks: readonly PublicJwk[];
} {
  const seenKids = new Set<string>();
  const publicKeys: KeyObject[] = [];
  const publicJwks: PublicJwk[] = [];
  for (const entry of entries) {
    if (seenKids.has(entry.jwk.kid)) {
      continue;
    }
    seenKids.add(entry.jwk.kid);
    publicKeys.push(entry.publicKey);
    publicJwks.push(entry.jwk);
  }
  return {
    publicKeys: Object.freeze(publicKeys),
    publicJwks: Object.freeze(publicJwks),
  };
}

/**
 * Selects Vault Transit, AWS KMS, or local PEM at startup and computes the
 * RFC 7638 JWK snapshot once so verification and JWKS reads make zero
 * external network calls per request.
 */
export async function buildSigningAdapters(
  config: ConfigService,
  deps?: SigningAdapterDeps,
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
    if (config.authVerifyingPublicKeysPem.length > 0) {
      throw new Error(
        'AUTH_VERIFYING_PUBLIC_KEYS_PEM must not be set in production',
      );
    }
  }

  const vaultTransit = config.authVaultTransit;
  if (vaultTransit) {
    const { signingVersion, jwk, verifyingKeys } =
      await fetchVaultTransitPublicKeys(vaultTransit, deps?.vaultFetch);
    const { publicKeys, publicJwks } = dedupeByKid(verifyingKeys);
    return {
      signer: new VaultTransitTokenSigner(
        vaultTransit,
        signingVersion,
        jwk.kid,
        binding,
        deps?.vaultFetch,
      ),
      verifier: new Es256TokenVerifier(publicKeys, binding),
      publicJwks,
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
    const client = deps?.kmsClientFactory
      ? deps.kmsClientFactory(region)
      : new KMSClient({ region });
    const kmsKeyIds = Array.from(
      new Set([keyId, ...config.authVerifyingKeyIds]),
    );
    const loadedKeys: LoadedPublicKey[] = [];

    for (const currentKeyId of kmsKeyIds) {
      let publicKeyResult;
      try {
        publicKeyResult = await client.send(
          new GetPublicKeyCommand({ KeyId: currentKeyId }),
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(
          `KMS GetPublicKey failed for "${currentKeyId}": ${reason}`,
        );
      }
      if (
        !publicKeyResult.PublicKey ||
        publicKeyResult.PublicKey.length === 0
      ) {
        throw new Error(
          `KMS did not return a public key for "${currentKeyId}"`,
        );
      }
      let publicKey: KeyObject;
      let jwk: PublicJwk;
      try {
        publicKey = createPublicKey({
          key: Buffer.from(publicKeyResult.PublicKey),
          format: 'der',
          type: 'spki',
        });
        jwk = toPublicJwk(publicKey);
      } catch {
        throw new Error(
          `KMS key "${currentKeyId}": JWT signing requires an EC P-256 key`,
        );
      }
      loadedKeys.push({ publicKey, jwk });
    }

    const { publicKeys, publicJwks } = dedupeByKid(loadedKeys);
    return {
      signer: new KmsTokenSigner(client, keyId, loadedKeys[0].jwk.kid, binding),
      verifier: new Es256TokenVerifier(publicKeys, binding),
      publicJwks,
    };
  }

  const pem = config.authSigningPrivateKeyPem;
  if (!pem) {
    throw new Error('AUTH_SIGNING_PRIVATE_KEY_PEM missing outside production');
  }
  let privateKey: KeyObject;
  let signingPublicKey: KeyObject;
  let signingJwk: PublicJwk;
  try {
    privateKey = createPrivateKey(pem);
    signingPublicKey = createPublicKey(privateKey);
    signingJwk = toPublicJwk(signingPublicKey);
  } catch {
    throw new Error('JWT signing requires an EC P-256 key');
  }

  const loadedKeys: LoadedPublicKey[] = [
    { publicKey: signingPublicKey, jwk: signingJwk },
  ];
  const extraPemBlocks = config.authVerifyingPublicKeysPem;
  for (let i = 0; i < extraPemBlocks.length; i += 1) {
    let publicKey: KeyObject;
    let jwk: PublicJwk;
    try {
      publicKey = createPublicKey(extraPemBlocks[i]);
      jwk = toPublicJwk(publicKey);
    } catch {
      throw new Error(
        `AUTH_VERIFYING_PUBLIC_KEYS_PEM key #${
          i + 1
        }: JWT signing requires an EC P-256 key`,
      );
    }
    loadedKeys.push({ publicKey, jwk });
  }

  const { publicKeys, publicJwks } = dedupeByKid(loadedKeys);
  return {
    signer: new LocalPemTokenSigner(privateKey, binding, signingJwk.kid),
    verifier: new Es256TokenVerifier(publicKeys, binding),
    publicJwks,
  };
}

const signingAdaptersProvider: Provider = {
  provide: SIGNING_ADAPTERS,
  useFactory: (config: ConfigService) => buildSigningAdapters(config),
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
