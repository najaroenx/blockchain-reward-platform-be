import { createPublicKey, KeyObject } from 'node:crypto';
import { TokenSignerPort } from '../../application/ports/token-signer.port';
import { Subject } from '../../domain/subject';
import { PublicJwk, toPublicJwk } from './jwk.util';
import { derToRaw, signToken, TokenBinding } from './jwt';

const VAULT_SIGNATURE_PATTERN = /^vault:v\d+:([A-Za-z0-9+/=]+)$/;

export type VaultFetch = (
  url: string,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export interface VaultTransitOptions {
  readonly addr: string;
  readonly token: string;
  readonly keyName: string;
}

export interface VaultTransitSigningKey {
  readonly signingVersion: number;
  readonly publicKey: KeyObject;
  readonly jwk: PublicJwk;
}

export async function fetchVaultTransitPublicKeys(
  options: VaultTransitOptions,
  fetchImpl: VaultFetch = fetch,
): Promise<VaultTransitSigningKey> {
  const baseUrl = options.addr.replace(/\/+$/, '');
  const url = `${baseUrl}/v1/transit/keys/${encodeURIComponent(
    options.keyName,
  )}`;

  let response: Awaited<ReturnType<VaultFetch>>;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: { 'X-Vault-Token': options.token },
    });
  } catch {
    throw new Error(
      `Vault Transit key request failed for "${options.keyName}"`,
    );
  }

  if (!response.ok) {
    throw new Error(
      `Vault Transit key read failed for "${options.keyName}" with status ${response.status}`,
    );
  }

  const body = (await response.json()) as {
    data?: {
      type?: unknown;
      latest_version?: unknown;
      keys?: Record<string, { public_key?: unknown } | undefined>;
    };
  } | null;

  const data = body?.data;
  if (!data || typeof data !== 'object') {
    throw new Error(
      `Vault Transit key "${options.keyName}" returned an invalid response`,
    );
  }
  if (data.type !== 'ecdsa-p256') {
    throw new Error('JWT signing requires an EC P-256 key');
  }

  const signingVersion = data.latest_version;
  if (
    typeof signingVersion !== 'number' ||
    !Number.isSafeInteger(signingVersion) ||
    signingVersion < 1
  ) {
    throw new Error(
      `Vault Transit key "${options.keyName}" has an invalid latest_version`,
    );
  }

  const pem = data.keys?.[String(signingVersion)]?.public_key;
  if (typeof pem !== 'string' || pem.length === 0) {
    throw new Error(
      `Vault Transit key "${options.keyName}" version ${signingVersion} did not return a public key`,
    );
  }

  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey(pem);
  } catch {
    throw new Error('JWT signing requires an EC P-256 key');
  }

  const jwk = toPublicJwk(publicKey);
  return { signingVersion, publicKey, jwk };
}

export class VaultTransitTokenSigner implements TokenSignerPort {
  private readonly signUrl: string;

  constructor(
    private readonly options: VaultTransitOptions,
    private readonly keyVersion: number,
    private readonly kid: string,
    private readonly binding?: TokenBinding,
    private readonly fetchImpl?: VaultFetch,
  ) {
    if (!kid) {
      throw new Error('VaultTransitTokenSigner requires a non-empty kid');
    }
    if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) {
      throw new Error(
        'VaultTransitTokenSigner requires a positive integer keyVersion',
      );
    }
    const baseUrl = options.addr.replace(/\/+$/, '');
    this.signUrl = `${baseUrl}/v1/transit/sign/${encodeURIComponent(
      options.keyName,
    )}/sha2-256`;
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
        const doFetch: VaultFetch = this.fetchImpl ?? globalThis.fetch;
        let response: Awaited<ReturnType<VaultFetch>>;
        try {
          response = await doFetch(this.signUrl, {
            method: 'POST',
            headers: {
              'X-Vault-Token': this.options.token,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              input: signingInput.toString('base64'),
              key_version: this.keyVersion,
              marshaling_algorithm: 'asn1',
            }),
          });
        } catch {
          throw new Error(
            `Vault Transit sign request failed for "${this.options.keyName}"`,
          );
        }

        if (!response.ok) {
          throw new Error(
            `Vault Transit sign failed for "${this.options.keyName}" with status ${response.status}`,
          );
        }

        const body = (await response.json()) as {
          data?: { signature?: unknown };
        } | null;
        const signature = body?.data?.signature;
        if (typeof signature !== 'string') {
          throw new Error('Vault Transit did not return a signature');
        }

        const match = VAULT_SIGNATURE_PATTERN.exec(signature);
        if (!match) {
          throw new Error(
            'Vault Transit returned an unexpected signature format',
          );
        }

        return derToRaw(Buffer.from(match[1], 'base64'));
      },
      this.binding,
      this.kid,
    );
  }
}
