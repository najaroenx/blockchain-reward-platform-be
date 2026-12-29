import { spawn } from 'node:child_process';
import { createPublicKey } from 'node:crypto';
import { resolve } from 'node:path';
import {
  CreateKeyCommand,
  GetPublicKeyCommand,
  KMSClient,
  SignCommand,
} from '@aws-sdk/client-kms';
import {
  computeAddress,
  keccak256,
  SigningKey,
  toUtf8Bytes,
  Wallet,
} from 'ethers';
import { signDigestWithKms } from '../../../../worker/src/infrastructure/kms-digest-signer';
import { KmsWalletProvisioner } from './kms-wallet-provisioner';

describe('KmsWalletProvisioner', () => {
  const privateKey = '0x' + '01'.repeat(32);
  const point = Buffer.from(
    new SigningKey(privateKey).publicKey.slice(2),
    'hex',
  );
  const der = createPublicKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'secp256k1',
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33, 65).toString('base64url'),
    },
  }).export({ format: 'der', type: 'spki' });
  const arn =
    'arn:aws:kms:ap-southeast-1:123456789012:key/12345678-1234-1234-1234-123456789012';

  it('derives the Ethereum address from the public key and retries only the public-key read', async () => {
    const notFound = new Error('Key is propagating');
    notFound.name = 'NotFoundException';
    const send = jest
      .fn()
      .mockResolvedValueOnce({ KeyMetadata: { Arn: arn } })
      .mockRejectedValueOnce(notFound)
      .mockResolvedValueOnce({
        KeySpec: 'ECC_SECG_P256K1',
        KeyUsage: 'SIGN_VERIFY',
        PublicKey: der,
      });
    const adapter = new KmsWalletProvisioner({ send } as unknown as KMSClient);

    await expect(adapter.createWallet('test')).resolves.toEqual({
      address: new Wallet(privateKey).address.toLowerCase(),
      keyRef: 'kms://' + arn,
    });
    expect(send.mock.calls.map(([command]) => command.constructor)).toEqual([
      CreateKeyCommand,
      GetPublicKeyCommand,
      GetPublicKeyCommand,
    ]);
    expect(send.mock.calls[0][0].input).toMatchObject({
      KeySpec: 'ECC_SECG_P256K1',
      KeyUsage: 'SIGN_VERIFY',
    });
    expect(send.mock.calls[2][0].input).toEqual({ KeyId: arn });
  });

  it('rejects key metadata for a different curve', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ KeyMetadata: { Arn: arn } })
      .mockResolvedValueOnce({
        KeySpec: 'ECC_NIST_P256',
        KeyUsage: 'SIGN_VERIFY',
        PublicKey: der,
      });
    const adapter = new KmsWalletProvisioner({ send } as unknown as KMSClient);
    await expect(adapter.createWallet('test')).rejects.toThrow(
      'Invalid merchant wallet key metadata',
    );
  });

  it('provisions and signs real secp256k1 digests end-to-end against sandbox/kms-local.mjs', async () => {
    const scriptPath = resolve(
      __dirname,
      '../../../../../sandbox/kms-local.mjs',
    );
    const child = spawn(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        KMS_PORT: '0',
        AWS_REGION: 'ap-southeast-1',
        SANDBOX_KMS_IN_MEMORY: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let client: KMSClient | undefined;
    try {
      const port = await new Promise<number>((resolvePort, rejectPort) => {
        let output = '';
        child.stdout.on('data', (chunk: Buffer) => {
          output += chunk.toString('utf8');
          const match = /listening on 0\.0\.0\.0:(\d+)/.exec(output);
          if (match) resolvePort(Number(match[1]));
        });
        child.once('error', rejectPort);
        child.once('exit', (code) =>
          rejectPort(new Error(`kms-local exited early: ${code}`)),
        );
      });

      client = new KMSClient({
        region: 'ap-southeast-1',
        endpoint: `http://127.0.0.1:${port}`,
        credentials: {
          accessKeyId: 'local-only',
          secretAccessKey: 'local-only',
        },
        maxAttempts: 1,
      });

      const provisioner = new KmsWalletProvisioner(client);
      const provisioned = await provisioner.createWallet('a'.repeat(64));
      expect(provisioned.address).toMatch(/^0x[0-9a-f]{40}$/);
      expect(provisioned.keyRef).toMatch(
        /^kms:\/\/arn:aws:kms:ap-southeast-1:000000000000:key\//,
      );

      const digest = keccak256(toUtf8Bytes('sandbox-kms-sign-check'));
      const sig = await signDigestWithKms(
        client,
        digest,
        provisioned.keyRef,
        provisioned.address,
      );
      expect(
        computeAddress(SigningKey.recoverPublicKey(digest, sig)).toLowerCase(),
      ).toBe(provisioned.address);

      // Invalid digest length -> ValidationException
      await expect(
        client.send(
          new SignCommand({
            KeyId: provisioned.keyRef.slice('kms://'.length),
            Message: new Uint8Array(16),
            MessageType: 'DIGEST',
            SigningAlgorithm: 'ECDSA_SHA_256',
          }),
        ),
      ).rejects.toMatchObject({ name: 'ValidationException' });

      // Missing key -> NotFoundException
      await expect(
        client.send(
          new SignCommand({
            KeyId: 'missing-key-id',
            Message: new Uint8Array(32),
            MessageType: 'DIGEST',
            SigningAlgorithm: 'ECDSA_SHA_256',
          }),
        ),
      ).rejects.toMatchObject({ name: 'NotFoundException' });
    } finally {
      client?.destroy();
      if (child.pid) {
        child.kill('SIGTERM');
      }
    }
  });
});
