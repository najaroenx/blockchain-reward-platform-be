import { AbiCoder, ZeroHash, toBeHex } from 'ethers';
import { configurationArgs } from './point-configuration.worker';

describe('PointToken v3 configuration', () => {
  it('encodes model A dates as UTC seconds', () => {
    const [model, config] = configurationArgs({
      business_model: 1,
      lot_policy: null,
      program_start_at: new Date('2030-01-01T00:00:00Z'),
      program_expire_at: new Date('2031-01-01T00:00:00Z'),
    });
    expect(model).toBe(1);
    expect([
      ...AbiCoder.defaultAbiCoder().decode(['uint256', 'uint256'], config),
    ]).toEqual([1893456000n, 1924992000n]);
  });

  it.each([
    [2, 'FEFO_ONLY', ZeroHash],
    [3, 'USER_SELECT', toBeHex(1, 32)],
    [4, 'FEFO_ONLY', ZeroHash],
    [4, 'USER_SELECT', toBeHex(1, 32)],
  ] as const)('encodes model %i with %s', (model, policy, expected) => {
    expect(
      configurationArgs({
        business_model: model,
        lot_policy: policy,
        program_start_at: null,
        program_expire_at: null,
      }),
    ).toEqual([model, expected]);
  });
});
