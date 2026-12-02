import { AbiCoder, id, MaxUint256 } from 'ethers';
import { decodeLog } from './decode';
import hardhatCoupon = require('./fixtures/hardhat-coupon-type-created.json');

describe('decodeLog', () => {
  const account = '0x' + 'ff'.repeat(20);
  const accountTopic = '0x' + '00'.repeat(12) + account.slice(2);
  const one = '0x' + '00'.repeat(31) + '01';
  const coder = AbiCoder.defaultAbiCoder();

  it('decodes the CouponTypeCreated log from a Hardhat transaction receipt', () => {
    expect(
      decodeLog('Coupon', hardhatCoupon.topics, hardhatCoupon.data),
    ).toEqual({
      status: 'DECODED',
      name: 'CouponTypeCreated',
      args: { typeId: '1', name: 'Hardhat Decoder Coupon' },
    });
  });

  it('identifies logs by ABI and distinguishes unknown from malformed logs', () => {
    const unknown = { status: 'UNKNOWN', name: 'UNKNOWN', args: null };
    const malformed = { status: 'MALFORMED', name: 'UNKNOWN', args: null };
    expect(decodeLog('THB', hardhatCoupon.topics, hardhatCoupon.data)).toEqual(
      unknown,
    );
    expect(decodeLog('Coupon', [], '0x1234')).toEqual(unknown);
    expect(decodeLog('Coupon', hardhatCoupon.topics, '0x')).toEqual(malformed);
    expect(
      decodeLog('Coupon', [...hardhatCoupon.topics, one], hardhatCoupon.data),
    ).toEqual(malformed);
  });

  it('keeps uint256 arrays and indexed addresses lossless', () => {
    const topics = [
      id('TransferBatch(address,address,address,uint256[],uint256[])'),
      accountTopic,
      accountTopic,
      accountTopic,
    ];
    const data = coder.encode(
      ['uint256[]', 'uint256[]'],
      [
        [1n, 2n],
        [MaxUint256, 1n],
      ],
    );
    expect(decodeLog('Coupon', topics, data)).toEqual({
      status: 'DECODED',
      name: 'TransferBatch',
      args: {
        operator: account,
        from: account,
        to: account,
        ids: ['1', '2'],
        values: [MaxUint256.toString(), '1'],
      },
    });
  });

  it('distinguishes the Coupon and Marketplace redemption signatures', () => {
    const indexed = [one, accountTopic];
    const couponTopics = [
      id('CouponRedeemed(uint256,address,uint256,string[])'),
      ...indexed,
    ];
    const marketplaceTopics = [
      id('CouponRedeemed(uint256,address,uint256)'),
      ...indexed,
    ];
    expect(
      decodeLog(
        'Coupon',
        couponTopics,
        coder.encode(['uint256', 'string[]'], [1n, ['ABC']]),
      ),
    ).toEqual({
      status: 'DECODED',
      name: 'CouponRedeemed',
      args: { typeId: '1', owner: account, amount: '1', redeemCodes: ['ABC'] },
    });
    for (const abi of ['Marketplace', 'MarketplaceUpgradeable'] as const) {
      expect(decodeLog(abi, marketplaceTopics, one)).toEqual({
        status: 'DECODED',
        name: 'MarketplaceCouponRedeemed',
        args: { typeId: '1', redeemer: account, amount: '1' },
      });
    }
  });
});
