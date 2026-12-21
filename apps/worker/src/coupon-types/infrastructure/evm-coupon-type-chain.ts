import { Interface } from 'ethers';
import { EvmOwnerChain } from '../../infrastructure/evm-owner-chain';
import { CouponTypeChain } from '../application/coupon-type-chain.port';

const couponAbi = new Interface([
  'function owner() view returns (address)',
  'function createCouponType(string name, uint256 startDate, uint256 expireDate) returns (uint256)',
]);

export async function connectCouponTypeChain(
  env: NodeJS.ProcessEnv,
): Promise<CouponTypeChain & { close(): void }> {
  const chain = await EvmOwnerChain.connect(
    {
      ...env,
      CONTRACT_ADDRESS: env.COUPON_CONTRACT_ADDRESS,
      CONTRACT_RUNTIME_HASH: env.COUPON_CONTRACT_RUNTIME_HASH,
      LOCAL_PRIVATE_KEY: env.COUPON_WORKER_LOCAL_PRIVATE_KEY,
    },
    couponAbi,
    'createCouponType',
    {
      allowBesu:
        env.THB_MINT_ENABLED === 'true' && env.APP_ENV === 'development',
    },
  );
  return {
    ownerAddress: chain.ownerAddress,
    pendingNonce: () => chain.pendingNonce(),
    signCreate: (coupon, nonce, keyRef) =>
      chain.sign(
        [coupon.name, coupon.startDate, coupon.expireDate],
        nonce,
        keyRef,
      ),
    broadcast: (raw, hash) => chain.broadcast(raw, hash),
    close: () => chain.close(),
  };
}
