import { createPublicKey } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import {
  CreateKeyCommand,
  GetPublicKeyCommand,
  KMSClient,
} from '@aws-sdk/client-kms';
import { OnModuleDestroy } from '@nestjs/common';
import { computeAddress } from 'ethers';
import {
  ProvisionedWallet,
  WalletProvisionerPort,
} from '../application/ports/wallet-provisioner.port';

const keySpec = 'ECC_SECG_P256K1';
const keyUsage = 'SIGN_VERIFY';
const requestTimeout = 5_000;

export class KmsWalletProvisioner
  implements WalletProvisionerPort, OnModuleDestroy
{
  constructor(private readonly client: KMSClient) {}

  async createWallet(requestRef: string): Promise<ProvisionedWallet> {
    const { KeyMetadata } = await this.client.send(
      new CreateKeyCommand({
        KeySpec: keySpec,
        KeyUsage: keyUsage,
        Description: 'Merchant wallet signup ' + requestRef,
      }),
      { abortSignal: AbortSignal.timeout(requestTimeout) },
    );
    if (!KeyMetadata?.Arn) throw new Error('KMS returned no wallet key ARN.');

    const publicKey = await this.readPublicKey(KeyMetadata.Arn);
    const { crv, x, y } = createPublicKey({
      key: Buffer.from(publicKey),
      format: 'der',
      type: 'spki',
    }).export({ format: 'jwk' });
    if (crv !== 'secp256k1' || !x || !y)
      throw new Error('Invalid merchant wallet public key.');

    const point = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(x, 'base64url'),
      Buffer.from(y, 'base64url'),
    ]);
    return {
      address: computeAddress('0x' + point.toString('hex')).toLowerCase(),
      keyRef: 'kms://' + KeyMetadata.Arn,
    };
  }

  onModuleDestroy(): void {
    this.client.destroy();
  }

  private async readPublicKey(arn: string): Promise<Uint8Array> {
    for (const delay of [0, 100, 300, 900]) {
      if (delay !== 0) await setTimeout(delay);
      try {
        const result = await this.client.send(
          new GetPublicKeyCommand({ KeyId: arn }),
          { abortSignal: AbortSignal.timeout(requestTimeout) },
        );
        if (
          result.KeySpec !== keySpec ||
          result.KeyUsage !== keyUsage ||
          !result.PublicKey
        ) {
          throw new Error('Invalid merchant wallet key metadata.');
        }
        return result.PublicKey;
      } catch (error) {
        if (!(error instanceof Error) || error.name !== 'NotFoundException')
          throw error;
      }
    }
    throw new Error('KMS wallet public key is not available yet.');
  }
}
