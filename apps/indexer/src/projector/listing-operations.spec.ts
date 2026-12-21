import { indexerSettings } from '../reader/settings';
import { resolveListingProjectorDeployment } from './listing-operations';

const coupon = '0x1111111111111111111111111111111111111111';
const marketplace = '0x2222222222222222222222222222222222222222';
const thb = '0x3333333333333333333333333333333333333333';
const blockHash = '0x' + 'a'.repeat(64);

describe('Listing projector deployment resolution', () => {
  it('resolves when Coupon is the primary cursor and MARKETPLACE_CONTRACT_ADDRESS is set', () => {
    const settings = indexerSettings({
      DATABASE_URL: 'postgresql://reward:pw@127.0.0.1:5432/reward',
      RPC_URL: 'http://127.0.0.1:8545',
      CHAIN_ID: '235',
      INDEXER_CONTRACT_ADDRESS: coupon,
      INDEXER_CONTRACT_ABI: 'Coupon',
      MARKETPLACE_CONTRACT_ADDRESS: marketplace,
      THB_CONTRACT_ADDRESS: thb,
      INDEXER_START_BLOCK: '1',
      INDEXER_START_BLOCK_HASH: blockHash,
    });

    expect(resolveListingProjectorDeployment(settings)).toEqual({
      marketplaceAddress: marketplace,
      marketplaceAbiName: 'Marketplace',
      couponAddress: coupon,
      configuredThbAddress: thb,
    });
  });

  it('resolves when Marketplace is the primary cursor and INDEXER_MARKETPLACE_COUPON_ADDRESS is set', () => {
    const settings = indexerSettings({
      DATABASE_URL: 'postgresql://reward:pw@127.0.0.1:5432/reward',
      RPC_URL: 'http://127.0.0.1:8545',
      CHAIN_ID: '31337',
      INDEXER_CONTRACT_ADDRESS: marketplace,
      INDEXER_CONTRACT_ABI: 'Marketplace',
      INDEXER_MARKETPLACE_COUPON_ADDRESS: coupon,
      INDEXER_START_BLOCK: '1',
      INDEXER_START_BLOCK_HASH: blockHash,
    });

    expect(resolveListingProjectorDeployment(settings)).toEqual({
      marketplaceAddress: marketplace,
      marketplaceAbiName: 'Marketplace',
      couponAddress: coupon,
      configuredThbAddress: undefined,
    });
  });

  it('returns undefined when Marketplace address is not configured on a Coupon-only cursor', () => {
    const settings = indexerSettings({
      DATABASE_URL: 'postgresql://reward:pw@127.0.0.1:5432/reward',
      RPC_URL: 'http://127.0.0.1:8545',
      CHAIN_ID: '235',
      INDEXER_CONTRACT_ADDRESS: coupon,
      INDEXER_CONTRACT_ABI: 'Coupon',
      INDEXER_START_BLOCK: '1',
      INDEXER_START_BLOCK_HASH: blockHash,
    });

    expect(resolveListingProjectorDeployment(settings)).toBeUndefined();
  });
});
