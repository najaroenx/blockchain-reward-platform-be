import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Interface } from 'ethers';
import {
  CONTRACT_ABIS,
  ContractAbiName,
  CouponAbi,
  MarketplaceAbi,
  MarketplaceUpgradeableAbi,
  ThbAbi,
  VaultAbi,
  contractAbiManifest,
} from './index';

const EXPECTED_REVISION = '1dc42d555046830c7320e46052696f62ab380dad';
const ABI_DIRECTORY = join(__dirname, 'abi');
const SHA256_ALGORITHM = 'sha256';
const EXPECTED_CONTRACT_NAMES: readonly ContractAbiName[] = [
  'Coupon',
  'Marketplace',
  'MarketplaceUpgradeable',
  'THB',
  'Vault',
];

describe('@app/contracts ABI bundle', () => {
  it('exports all five pinned contract ABIs matching manifest SHA-256 checksums', () => {
    expect(contractAbiManifest.revision).toBe(EXPECTED_REVISION);
    expect(Object.keys(CONTRACT_ABIS)).toEqual(EXPECTED_CONTRACT_NAMES);

    for (const contractName of EXPECTED_CONTRACT_NAMES) {
      const fileName = `${contractName}.json`;
      const rawContent = readFileSync(join(ABI_DIRECTORY, fileName), 'utf8');
      const actualSha256 = createHash(SHA256_ALGORITHM)
        .update(rawContent, 'utf8')
        .digest('hex');

      expect(contractAbiManifest.contracts[fileName]).toBe(actualSha256);
      expect(Array.isArray(CONTRACT_ABIS[contractName])).toBe(true);
    }
  });

  it('constructs valid ethers Interface instances with expected core functions and events', () => {
    const couponInterface = new Interface(CouponAbi);
    const marketplaceInterface = new Interface(MarketplaceAbi);
    const upgradeableInterface = new Interface(MarketplaceUpgradeableAbi);
    const thbInterface = new Interface(ThbAbi);
    const vaultInterface = new Interface(VaultAbi);

    expect(couponInterface.getFunction('createCouponType')?.name).toBe(
      'createCouponType',
    );
    expect(couponInterface.getEvent('CouponRedeemed')?.format('sighash')).toBe(
      'CouponRedeemed(uint256,address,uint256,string[])',
    );
    expect(marketplaceInterface.getFunction('listCoupon')?.name).toBe(
      'listCoupon',
    );
    expect(upgradeableInterface.getFunction('buyCoupon')?.name).toBe(
      'buyCoupon',
    );
    expect(thbInterface.getFunction('mint')?.name).toBe('mint');
    expect(vaultInterface.getFunction('lockFunds')?.name).toBe('lockFunds');
    expect(vaultInterface.getFunction('releaseFundsPartial')?.name).toBe(
      'releaseFundsPartial',
    );
  });

  it('returns null when looking up nonexistent functions or empty signatures', () => {
    const couponInterface = new Interface(CouponAbi);
    expect(couponInterface.getFunction('nonExistentFunction')).toBeNull();
    expect(couponInterface.getFunction('')).toBeNull();
  });
});
