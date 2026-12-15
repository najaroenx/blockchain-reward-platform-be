export interface ProvisionedWallet {
  readonly address: string;
  readonly keyRef: string;
}

export interface WalletProvisionerPort {
  createWallet(requestRef: string): Promise<ProvisionedWallet>;
}
