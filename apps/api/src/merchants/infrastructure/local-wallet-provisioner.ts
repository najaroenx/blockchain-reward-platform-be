import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  ProvisionedWallet,
  WalletProvisionerPort,
} from '../application/ports/wallet-provisioner.port';

/**
 * Dev/test-only stand-in for the real KMS wallet adapter (Phase 0 decision,
 * see merchants/IMPLEMENTATION_PLAN.md). Produces an address shaped like a
 * real EOA (`0x` + 40 hex chars, satisfying `ck_wallet_address_len`) derived
 * deterministically from a test request. Its key reference is a fixture.
 * Never use this outside dev/test.
 */
@Injectable()
export class LocalWalletProvisioner implements WalletProvisionerPort {
  async createWallet(requestRef: string): Promise<ProvisionedWallet> {
    const digest = createHash('sha256')
      .update('merchant-test-wallet:' + requestRef)
      .digest('hex');
    const address = '0x' + digest.slice(-40);
    const keyRef = 'mock-kms://merchant/' + requestRef;
    return { address, keyRef };
  }
}
