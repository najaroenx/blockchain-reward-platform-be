import { Interface } from 'ethers';
import { sandboxThbAbi, sandboxThbRuntimeHash } from '@app/contracts';
import { EvmOwnerChain } from '../infrastructure/evm-owner-chain';

export async function connectThbChain(env: NodeJS.ProcessEnv) {
  if (
    env.APP_ENV === 'production' ||
    ![235, 1337, 31337].includes(Number(env.CHAIN_ID))
  ) {
    throw new Error(
      'THB minting requires the verified sandbox or a local test chain.',
    );
  }
  return EvmOwnerChain.connect(
    {
      ...env,
      CONTRACT_ADDRESS: env.THB_CONTRACT_ADDRESS,
      CONTRACT_RUNTIME_HASH: sandboxThbRuntimeHash,
      LOCAL_PRIVATE_KEY: env.THB_MINT_LOCAL_PRIVATE_KEY,
    },
    new Interface(sandboxThbAbi),
    'mint',
    { allowBesu: true, expectedDecimals: 18n },
  );
}
