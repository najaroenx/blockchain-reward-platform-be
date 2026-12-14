export interface ProvisionedWallet {
  readonly address: string;
  readonly keyRef: string;
}

/**
 * Abstraction over wherever the wallet's private key actually lives — mirrors
 * auth's `TokenSignerPort`. The real (KMS) adapter is an open Phase 0
 * decision (see merchants/IMPLEMENTATION_PLAN.md); only a local/dev adapter
 * exists so far, and it never produces a key usable for real signing.
 */
export interface WalletProvisionerPort {
  createWallet(scopeKey: string): Promise<ProvisionedWallet>;
}
