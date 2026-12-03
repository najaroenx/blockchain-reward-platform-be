import { createSign, generateKeyPairSync, KeyObject } from 'node:crypto';
import {
  GetPublicKeyCommand,
  KMSClient,
  SignCommand,
} from '@aws-sdk/client-kms';
import { TokenVerificationErrorException } from '../../application/exceptions/auth.exceptions';
import { TokenSignerPort } from '../../application/ports/token-signer.port';
import { TokenVerifierPort } from '../../application/ports/token-verifier.port';
import { Subject } from '../../domain/subject';
import { KmsTokenSigner } from './kms-token-signer';
import { LocalPemTokenSigner } from './local-pem-token-signer';
import { Es256TokenVerifier } from './token-verifier';

const SUBJECT: Subject = {
  kind: 'MERCHANT_ADMIN',
  id: 'adm_1',
  merchantId: 'mch_1',
};
const SESSION_ID = 'ses_abc123';
const ACCESS_TOKEN_TTL_SECONDS = 3_600;

/**
 * A fake KMSClient backed by a real local EC key, so KmsTokenSigner's DER
 * (KMS) -> raw (JOSE) conversion is exercised against a real DER signature,
 * not a hand-built fixture.
 */
class FakeKmsClient {
  constructor(
    private readonly keyPair: { privateKey: KeyObject; publicKey: KeyObject },
  ) {}

  async send(command: SignCommand | GetPublicKeyCommand): Promise<unknown> {
    if (command instanceof SignCommand) {
      // MessageType: 'RAW' -> KMS hashes the message itself before signing,
      // same as createSign('SHA256') does here.
      const signer = createSign('SHA256');
      signer.update(Buffer.from(command.input.Message!));
      signer.end();
      // No dsaEncoding option -> Node's default DER output, same shape KMS returns.
      const signature = signer.sign(this.keyPair.privateKey);
      return { Signature: signature };
    }
    if (command instanceof GetPublicKeyCommand) {
      return {
        PublicKey: this.keyPair.publicKey.export({
          format: 'der',
          type: 'spki',
        }),
      };
    }
    throw new Error('unexpected command');
  }
}

function buildLocalAdapters(): {
  signer: TokenSignerPort;
  verifier: TokenVerifierPort;
} {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  });
  return {
    signer: new LocalPemTokenSigner(privateKey),
    verifier: new Es256TokenVerifier(publicKey),
  };
}

function buildKmsAdapters(): {
  signer: TokenSignerPort;
  verifier: TokenVerifierPort;
} {
  const keyPair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const client = new FakeKmsClient(keyPair) as unknown as KMSClient;
  return {
    signer: new KmsTokenSigner(client, 'fake-key-id'),
    verifier: new Es256TokenVerifier(keyPair.publicKey),
  };
}

describe.each([
  ['local PEM', buildLocalAdapters],
  ['KMS (mocked, real DER signature)', buildKmsAdapters],
])('%s signing adapter', (_name, build) => {
  it('signs a token the matching verifier accepts, round-tripping subject and session', async () => {
    const { signer, verifier } = build();
    const token = await signer.sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );

    const verified = await verifier.verify(token);

    expect(verified.subject).toEqual(SUBJECT);
    expect(verified.sessionId).toBe(SESSION_ID);
  });

  it('writes the requested lifetime into the signed claims', async () => {
    const now = 1_800_000_000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now * 1_000);
    try {
      const { signer, verifier } = build();
      const token = await signer.sign(
        SUBJECT,
        SESSION_ID,
        ACCESS_TOKEN_TTL_SECONDS,
      );
      const [, payload] = token.split('.');
      const claims: unknown = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      );

      expect(claims).toMatchObject({
        iat: now,
        exp: now + ACCESS_TOKEN_TTL_SECONDS,
      });
      await expect(verifier.verify(token)).resolves.toMatchObject({
        sessionId: SESSION_ID,
      });
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects a token whose signature was tampered with', async () => {
    const { signer, verifier } = build();
    const token = await signer.sign(
      SUBJECT,
      SESSION_ID,
      ACCESS_TOKEN_TTL_SECONDS,
    );
    const [header, payload, signature] = token.split('.');
    const tamperedChar = signature[0] === 'A' ? 'B' : 'A';
    const tampered = `${header}.${payload}.${tamperedChar}${signature.slice(
      1,
    )}`;

    await expect(verifier.verify(tampered)).rejects.toBeInstanceOf(
      TokenVerificationErrorException,
    );
  });

  it('rejects a malformed token', async () => {
    const { verifier } = build();
    await expect(verifier.verify('not-a-jwt')).rejects.toBeInstanceOf(
      TokenVerificationErrorException,
    );
  });
});

it('rejects a token signed by one key when verified against an unrelated key', async () => {
  const { signer } = buildLocalAdapters();
  const { verifier: unrelatedVerifier } = buildLocalAdapters();

  const token = await signer.sign(
    SUBJECT,
    SESSION_ID,
    ACCESS_TOKEN_TTL_SECONDS,
  );

  await expect(unrelatedVerifier.verify(token)).rejects.toBeInstanceOf(
    TokenVerificationErrorException,
  );
});
