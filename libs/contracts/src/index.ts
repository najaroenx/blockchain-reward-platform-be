import type { InterfaceAbi } from 'ethers';
import CouponJson = require('./abi/Coupon.json');
import MarketplaceJson = require('./abi/Marketplace.json');
import MarketplaceUpgradeableJson = require('./abi/MarketplaceUpgradeable.json');
import ThbJson = require('./abi/THB.json');
import VaultJson = require('./abi/Vault.json');
import manifestJson = require('./abi/manifest.json');

export interface ContractAbiManifest {
  readonly repository: string;
  readonly revision: string;
  readonly deployment_status: string;
  readonly contracts: Readonly<Record<string, string>>;
}

export const CouponAbi: InterfaceAbi = CouponJson;
export const MarketplaceAbi: InterfaceAbi = MarketplaceJson;
export const MarketplaceUpgradeableAbi: InterfaceAbi =
  MarketplaceUpgradeableJson;
export const ThbAbi: InterfaceAbi = ThbJson;
export const VaultAbi: InterfaceAbi = VaultJson;

export const CONTRACT_ABIS = {
  Coupon: CouponAbi,
  Marketplace: MarketplaceAbi,
  MarketplaceUpgradeable: MarketplaceUpgradeableAbi,
  THB: ThbAbi,
  Vault: VaultAbi,
} as const satisfies Record<string, InterfaceAbi>;

export type ContractAbiName = keyof typeof CONTRACT_ABIS;

export const contractAbiManifest: ContractAbiManifest = manifestJson;
