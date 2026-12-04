import { randomBytes, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  ProvisionedWallet,
  WalletProvisionerPort,
} from '../application/ports/wallet-provisioner.port';

/**
 * Dev/test-only stand-in for the real KMS wallet adapter (Phase 0 decision,
 * see merchants/IMPLEMENTATION_PLAN.md). Produces an address shaped like a
 * real EOA (`0x` + 40 hex chars, satisfying `ck_wallet_address_len`) but it
 * is random bytes, not derived from any key — `keyRef` points at nothing.
 * Never use this outside dev/test.
 */
@Injectable()
export class LocalWalletProvisioner implements WalletProvisionerPort {
  async createWallet(_scopeKey: string): Promise<ProvisionedWallet> {
    const address = '0x' + randomBytes(20).toString('hex');
    const keyRef = `local/${randomUUID()}`;
    return { address, keyRef };
  }
}
