import { Wallet } from 'ethers';
import {
  couponContractInterface,
  encodeDelistCoupon,
  encodeListCoupon,
  encodeSetApprovalForAll,
  EvmMarketplaceChain,
  marketplaceContractInterfaces,
  SellerKeyMismatch,
} from './marketplace-chain';
import {
  ListingCreateNotReady,
  ListingCreateTarget,
  resolveListingPaymentToken,
} from './prepare-listing-create.handler';
import { SellerSignerUnavailable, signSellerStep } from './sign-seller-step';

const marketplaceAddress = '0x1111111111111111111111111111111111111111';
const couponAddress = '0x2222222222222222222222222222222222222222';
const thbAddress = '0x3333333333333333333333333333333333333333';
const pointAddress = '0x4444444444444444444444444444444444444444';

function baseTarget(
  overrides: Partial<ListingCreateTarget> = {},
): ListingCreateTarget {
  return {
    operation_id: 'op_lst_1',
    operation_status: 'PENDING',
    listing_id: 'lst_1',
    seller_kind: 'MERCHANT',
    seller_id: 'mch_1',
    unit_price: '50000000000000000000',
    quantity: 3,
    wallet_address: '0x5555555555555555555555555555555555555555',
    wallet_key_ref: 'kms://arn:aws:kms:ap-southeast-1:000000000000:key/k1',
    coupon_contract_address: couponAddress,
    chain_type_id: '1',
    payment_kind: 'THB',
    point_type_id: null,
    payload_payment_token: null,
    point_token_address: null,
    point_type_status: null,
    step1_id: 'op_lst_1_s1',
    step1_status: 'PENDING',
    step1_signed: false,
    step2_id: 'op_lst_1_s2',
    step2_status: 'PENDING',
    step2_signed: false,
    ...overrides,
  };
}

describe('Worker listing-create helpers', () => {
  it('encodes setApprovalForAll and listCoupon matching @app/contracts ABI', () => {
    const approvalData = encodeSetApprovalForAll(marketplaceAddress);
    const decodedApproval = couponContractInterface.parseTransaction({
      data: approvalData,
    });
    expect(decodedApproval?.name).toBe('setApprovalForAll');
    expect(String(decodedApproval?.args[0]).toLowerCase()).toBe(
      marketplaceAddress,
    );
    expect(decodedApproval?.args[1]).toBe(true);

    const listData = encodeListCoupon({
      typeId: 7n,
      amount: 4n,
      pricePerUnit: 250n,
      paymentToken: pointAddress,
    });
    const decodedList =
      marketplaceContractInterfaces.Marketplace.parseTransaction({
        data: listData,
      });
    expect(decodedList?.name).toBe('listCoupon');
    expect(decodedList?.args[0]).toBe(7n);
    expect(decodedList?.args[1]).toBe(4n);
    expect(decodedList?.args[2]).toBe(250n);
    expect(String(decodedList?.args[3]).toLowerCase()).toBe(pointAddress);

    const delistData = encodeDelistCoupon(42n);
    const decodedDelist =
      marketplaceContractInterfaces.Marketplace.parseTransaction({
        data: delistData,
      });
    expect(decodedDelist?.name).toBe('delistCoupon');
    expect(decodedDelist?.args[0]).toBe(42n);
  });

  it('resolves THB and deployed POINT payment tokens and rejects invalid tokens', async () => {
    const chain = {
      thbAddress,
      hasCode: jest.fn(async (addr: string) => addr === pointAddress),
    };

    await expect(resolveListingPaymentToken(baseTarget(), chain)).resolves.toBe(
      thbAddress,
    );

    await expect(
      resolveListingPaymentToken(
        baseTarget({
          payment_kind: 'THB',
          point_type_id: 'pt_unexpected',
        }),
        chain,
      ),
    ).rejects.toBeInstanceOf(ListingCreateNotReady);

    await expect(
      resolveListingPaymentToken(
        baseTarget({
          payment_kind: 'POINT',
          point_type_id: 'pt_live',
          point_type_status: 'LIVE',
          payload_payment_token: pointAddress,
          point_token_address: pointAddress,
        }),
        chain,
      ),
    ).resolves.toBe(pointAddress);

    // Rejects POINT token equal to THB token
    await expect(
      resolveListingPaymentToken(
        baseTarget({
          payment_kind: 'POINT',
          point_type_id: 'pt_bad',
          point_type_status: 'LIVE',
          payload_payment_token: thbAddress,
          point_token_address: thbAddress,
        }),
        chain,
      ),
    ).rejects.toBeInstanceOf(ListingCreateNotReady);

    // Rejects POINT token with no deployed bytecode
    await expect(
      resolveListingPaymentToken(
        baseTarget({
          payment_kind: 'POINT',
          point_type_id: 'pt_nocode',
          point_type_status: 'LIVE',
          payload_payment_token: '0x6666666666666666666666666666666666666666',
          point_token_address: '0x6666666666666666666666666666666666666666',
        }),
        chain,
      ),
    ).rejects.toBeInstanceOf(ListingCreateNotReady);
  });

  it('refuses disabled seller signers and advances max(DB nonce, pending nonce)', async () => {
    const seller = '0x5555555555555555555555555555555555555555';
    const disabledDb = {
      query: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            address: seller,
            key_ref: 'kms://key-1',
            next_nonce: '3',
            enabled: false,
          },
        ]),
    };

    await expect(
      signSellerStep(
        disabledDb,
        {
          stepId: 'st_1',
          sellerWalletAddress: seller,
          walletKeyRef: 'kms://key-1',
        },
        { pendingNonce: async () => 5 },
        async () => ({
          raw: new Uint8Array([1, 2]),
          hash: '0x' + 'a'.repeat(64),
        }),
      ),
    ).rejects.toBeInstanceOf(SellerSignerUnavailable);

    const enabledQueries: Array<{ sql: string; params: readonly unknown[] }> =
      [];
    const enabledDb = {
      query: jest.fn(async (sql: string, params: readonly unknown[] = []) => {
        enabledQueries.push({ sql, params });
        if (sql.includes('SELECT address, key_ref')) {
          return [
            {
              address: seller,
              key_ref: 'kms://key-1',
              next_nonce: '2',
              enabled: true,
            },
          ];
        }
        if (sql.includes('UPDATE operation_step')) {
          return [{ id: 'st_1' }];
        }
        return [];
      }),
    };

    const result = await signSellerStep(
      enabledDb,
      {
        stepId: 'st_1',
        sellerWalletAddress: seller,
        walletKeyRef: 'kms://key-1',
      },
      { pendingNonce: async () => 7 },
      async (nonce) => {
        expect(nonce).toBe(7);
        return {
          raw: new Uint8Array([0xde, 0xad]),
          hash: '0x' + 'B'.repeat(64),
        };
      },
    );

    expect(result).toEqual({
      signerAddress: seller,
      nonce: 7,
      txHash: '0x' + 'b'.repeat(64),
    });
    expect(enabledQueries[2].params).toEqual([seller, 8]);
  });

  it('rejects local seller private keys in production or with mismatched address', async () => {
    const wallet = Wallet.createRandom();
    await expect(
      EvmMarketplaceChain.connect({
        APP_ENV: 'production',
        RPC_URL: 'http://127.0.0.1:8545',
        CHAIN_ID: '31337',
        MARKETPLACE_CONTRACT_ADDRESS: marketplaceAddress,
        COUPON_CONTRACT_ADDRESS: couponAddress,
        THB_CONTRACT_ADDRESS: thbAddress,
        MARKETPLACE_SELLER_LOCAL_KEYS: JSON.stringify({
          [wallet.address.toLowerCase()]: wallet.privateKey,
        }),
      }),
    ).rejects.toThrow('local development chain');

    await expect(
      EvmMarketplaceChain.connect({
        APP_ENV: 'test',
        RPC_URL: 'http://127.0.0.1:8545',
        CHAIN_ID: '31337',
        MARKETPLACE_CONTRACT_ADDRESS: marketplaceAddress,
        COUPON_CONTRACT_ADDRESS: couponAddress,
        THB_CONTRACT_ADDRESS: thbAddress,
        MARKETPLACE_SELLER_LOCAL_KEYS: JSON.stringify({
          [marketplaceAddress]: wallet.privateKey,
        }),
      }),
    ).rejects.toBeInstanceOf(SellerKeyMismatch);
  });
});
