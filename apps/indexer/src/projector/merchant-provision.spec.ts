import { keccak256, Wallet } from 'ethers';
import { contractInterfaces } from '../decode/decode';
import { ChainLog } from '../reader/chain-reader';
import {
  MerchantProvisionStep,
  MerchantProvisionStepName,
  verifyMerchantProvisionLog,
  verifyMerchantProvisionTx,
} from './merchant-provision';

const chainId = 31337;
const marketplaceAddress = '0x2222222222222222222222222222222222222222';
const couponAddress = '0x1111111111111111111111111111111111111111';
const stranger = '0x4444444444444444444444444444444444444444';
const deployment = {
  marketplaceAddress,
  marketplaceAbiName: 'Marketplace' as const,
  couponAddress,
};
const owner = Wallet.createRandom();
const merchant = Wallet.createRandom();
const merchantAddress = merchant.address.toLowerCase();
const { Marketplace, Coupon } = contractInterfaces;

const whitelistData = (account: string) =>
  Marketplace.encodeFunctionData('addToWhitelist', [account]);
const approvalData = (operator: string, approved: boolean) =>
  Coupon.encodeFunctionData('setApprovalForAll', [operator, approved]);

async function step(
  name: MerchantProvisionStepName,
  overrides: Partial<{
    signer: typeof owner;
    to: string;
    data: string;
    value: bigint;
    chainId: number;
  }> = {},
): Promise<MerchantProvisionStep> {
  const whitelist = name === 'whitelistMerchant';
  const { signer = whitelist ? owner : merchant, ...tx } = overrides;
  const raw = await signer.signTransaction({
    type: 0,
    chainId,
    nonce: 0,
    gasPrice: 0,
    gasLimit: 100_000,
    value: 0n,
    to: whitelist ? marketplaceAddress : couponAddress,
    data: whitelist
      ? whitelistData(merchantAddress)
      : approvalData(marketplaceAddress, true),
    ...tx,
  });
  return {
    step_id: 's',
    step_name: name,
    step_status: 'SUBMITTED',
    tx_hash: keccak256(raw),
    signer_address: signer.address.toLowerCase(),
    raw_tx: Buffer.from(raw.slice(2), 'hex'),
    operation_id: 'o',
    operation_status: 'SUBMITTED',
    wallet_address: merchantAddress,
  };
}

function log(
  address: string,
  encoded: { topics: unknown[]; data: string },
): ChainLog {
  return {
    address,
    topics: encoded.topics as string[],
    data: encoded.data,
    blockHash: '0x',
    blockNumber: 1,
    transactionHash: '0x',
    logIndex: 0,
    removed: false,
  };
}
const whitelisted = (address: string, account: string) =>
  log(address, Marketplace.encodeEventLog('AddressWhitelisted', [account]));
const approval = (
  address: string,
  account: string,
  operator: string,
  approved: boolean,
) =>
  log(
    address,
    Coupon.encodeEventLog('ApprovalForAll', [account, operator, approved]),
  );

describe('merchant provision evidence', () => {
  it.each(['whitelistMerchant', 'setApprovalForAll'] as const)(
    'accepts the expected %s transaction',
    async (name) => {
      const target = await step(name);
      expect(() =>
        verifyMerchantProvisionTx(target, deployment, chainId),
      ).not.toThrow();
    },
  );

  it.each([
    ['another contract', 'whitelistMerchant', { to: couponAddress }],
    ['another account', 'whitelistMerchant', { data: whitelistData(stranger) }],
    ['another chain', 'whitelistMerchant', { chainId: 1 }],
    ['a value transfer', 'whitelistMerchant', { value: 1n }],
    ['another contract', 'setApprovalForAll', { to: marketplaceAddress }],
    [
      'another operator',
      'setApprovalForAll',
      { data: approvalData(stranger, true) },
    ],
    [
      'a revoked approval',
      'setApprovalForAll',
      { data: approvalData(marketplaceAddress, false) },
    ],
    [
      'a signer that is not the merchant',
      'setApprovalForAll',
      { signer: owner },
    ],
  ] as const)('rejects %s in %s', async (_case, name, overrides) => {
    const target = await step(name, overrides);
    expect(() =>
      verifyMerchantProvisionTx(target, deployment, chainId),
    ).toThrow('projector_merchant_provision_tx_mismatch');
  });

  it('rejects bytes that do not belong to the recorded hash or do not decode', async () => {
    const target = await step('whitelistMerchant');
    for (const broken of [
      { ...target, tx_hash: `0x${'0'.repeat(64)}` },
      { ...target, raw_tx: Buffer.from('01', 'hex') },
    ])
      expect(() =>
        verifyMerchantProvisionTx(broken, deployment, chainId),
      ).toThrow('projector_merchant_provision_tx_mismatch');
  });

  it('picks the matching log among unrelated ones', async () => {
    const first = whitelisted(marketplaceAddress, merchantAddress);
    expect(
      verifyMerchantProvisionLog(
        await step('whitelistMerchant'),
        [whitelisted(couponAddress, merchantAddress), first],
        deployment,
      ),
    ).toBe(first);
    const second = approval(
      couponAddress,
      merchantAddress,
      marketplaceAddress,
      true,
    );
    expect(
      verifyMerchantProvisionLog(
        await step('setApprovalForAll'),
        [first, second],
        deployment,
      ),
    ).toBe(second);
  });

  it.each([
    ['no log', 'whitelistMerchant', [], 'missing_event'],
    [
      'the wrong emitter',
      'whitelistMerchant',
      [whitelisted(couponAddress, merchantAddress)],
      'missing_event',
    ],
    [
      'another account',
      'whitelistMerchant',
      [whitelisted(marketplaceAddress, stranger)],
      'args_mismatch',
    ],
    [
      'the wrong emitter',
      'setApprovalForAll',
      [approval(marketplaceAddress, merchantAddress, marketplaceAddress, true)],
      'missing_event',
    ],
    [
      'another account',
      'setApprovalForAll',
      [approval(couponAddress, stranger, marketplaceAddress, true)],
      'args_mismatch',
    ],
    [
      'another operator',
      'setApprovalForAll',
      [approval(couponAddress, merchantAddress, stranger, true)],
      'args_mismatch',
    ],
    [
      'approved = false',
      'setApprovalForAll',
      [approval(couponAddress, merchantAddress, marketplaceAddress, false)],
      'args_mismatch',
    ],
  ] as const)('rejects %s for %s', async (_case, name, logs, reason) => {
    const target = await step(name);
    expect(() => verifyMerchantProvisionLog(target, logs, deployment)).toThrow(
      `projector_merchant_provision_${reason}`,
    );
  });
});
