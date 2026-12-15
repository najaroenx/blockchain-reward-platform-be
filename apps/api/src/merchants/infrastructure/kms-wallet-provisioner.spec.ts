import { createPublicKey } from 'node:crypto';
import {
  CreateKeyCommand,
  GetPublicKeyCommand,
  KMSClient,
} from '@aws-sdk/client-kms';
import { SigningKey, Wallet } from 'ethers';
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
});
