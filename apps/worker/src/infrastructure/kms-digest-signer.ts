import { KMSClient, SignCommand } from '@aws-sdk/client-kms';
import {
  computeAddress,
  getAddress,
  getBytes,
  hexlify,
  Signature,
  SigningKey,
  toBeHex,
} from 'ethers';

const curveOrder =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export class KmsSignerAddressMismatch extends Error {
  constructor() {
    super('The KMS key public address does not match the expected signer.');
  }
}

export function normalizeKmsKeyId(keyRef: string): string {
  const trimmed = keyRef.trim();
  return trimmed.startsWith('kms://')
    ? trimmed.slice('kms://'.length)
    : trimmed;
}

export async function signDigestWithKms(
  kms: KMSClient,
  digest: string,
  keyRef: string,
  expectedAddress: string,
  timeoutMs = 7_000,
): Promise<Signature> {
  const keyId = normalizeKmsKeyId(keyRef);
  if (!keyId) {
    throw new Error('KMS key reference is empty.');
  }
  const result = await kms.send(
    new SignCommand({
      KeyId: keyId,
      Message: getBytes(digest),
      MessageType: 'DIGEST',
      SigningAlgorithm: 'ECDSA_SHA_256',
    }),
    { abortSignal: AbortSignal.timeout(timeoutMs) },
  );
  if (!result.Signature) {
    throw new Error('KMS returned no ECDSA signature.');
  }
  const { r, s } = readDerSignature(result.Signature);
  const lowS = s > curveOrder / 2n ? curveOrder - s : s;
  const target = getAddress(expectedAddress);
  for (const yParity of [0, 1] as const) {
    const signature = Signature.from({
      r: toBeHex(r, 32),
      s: toBeHex(lowS, 32),
      yParity,
    });
    const recovered = SigningKey.recoverPublicKey(digest, signature);
    if (computeAddress(recovered) === target) {
      return signature;
    }
  }
  throw new KmsSignerAddressMismatch();
}

export function readDerSignature(bytes: Uint8Array): { r: bigint; s: bigint } {
  function readInteger(offset: number) {
    const length = bytes[offset + 1];
    const start = offset + 2;
    const end = start + length;
    if (
      bytes[offset] !== 2 ||
      length < 1 ||
      length > 33 ||
      end > bytes.length
    ) {
      throw new Error('Invalid KMS ECDSA integer.');
    }
    const value = BigInt(hexlify(bytes.subarray(start, end)));
    if ((bytes[start] & 0x80) !== 0 || value === 0n || value >= curveOrder) {
      throw new Error('Invalid KMS ECDSA coordinate.');
    }
    return { value, end };
  }
  if (bytes.length < 8 || bytes[0] !== 0x30 || bytes[1] !== bytes.length - 2) {
    throw new Error('Invalid KMS ECDSA signature.');
  }
  const r = readInteger(2);
  const s = readInteger(r.end);
  if (s.end !== bytes.length) {
    throw new Error('Invalid KMS ECDSA signature length.');
  }
  return { r: r.value, s: s.value };
}
