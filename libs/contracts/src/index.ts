import type { InterfaceAbi } from 'ethers';
import CouponJson = require('./abi/Coupon.json');
import MarketplaceJson = require('./abi/Marketplace.json');
import MarketplaceUpgradeableJson = require('./abi/MarketplaceUpgradeable.json');
import ThbJson = require('./abi/THB.json');
import VaultJson = require('./abi/Vault.json');
import manifestJson = require('./abi/manifest.json');
import PointTokenJson = require('./abi/point-loyalty/PointToken.json');
import PointTokenFactoryJson = require('./abi/point-loyalty/PointTokenFactory.json');
import UpgradablePointFactoryJson = require('./abi/point-loyalty/UpgradablePointFactory.json');
import pointLoyaltyManifestJson = require('./abi/point-loyalty/manifest.json');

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

export const PointTokenAbi: InterfaceAbi = PointTokenJson;
export const PointTokenFactoryAbi: InterfaceAbi = PointTokenFactoryJson;
export const UpgradablePointFactoryAbi: InterfaceAbi =
  UpgradablePointFactoryJson;
export const pointLoyaltyAbiManifest: ContractAbiManifest =
  pointLoyaltyManifestJson;

// Sandbox image 95562169760e runs the Ownable THB from a07b11b.
export const sandboxThbRuntimeHash =
  '0xc239ba0d8115586a7afdf35d81b4bbcfbe21e41df149156f6f86df79347187c1';
export const sandboxThbAbi: InterfaceAbi = [
  'function owner() view returns (address)',
  'function decimals() view returns (uint8)',
  'function mint(address to, uint256 amount)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
];

export const pointFactoryRuntimeHash =
  '0x6472ed69196c621b1600190df6a1a5f1ca9b5456444be5bb62cf974cf28206d8';
