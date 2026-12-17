import {
  FetchRequest,
  getAddress,
  getBytes,
  hexlify,
  Interface,
  JsonRpcProvider,
  keccak256,
  Transaction,
  Wallet,
} from 'ethers';
import { z } from 'zod';
import abi = require('../../../../legacy-python/src/marketplace/infrastructure/blockchain/abi/THB.json');

const thb = new Interface(abi);
const settings = z.object({
  RPC_URL: z.url({ protocol: /^https?$/ }),
  CHAIN_ID: z.coerce.number().int(),
  THB_CONTRACT_ADDRESS: z.string().regex(/^0x[0-9a-f]{40}$/i),
  THB_CONTRACT_RUNTIME_HASH: z.string().regex(/^0x[0-9a-f]{64}$/i),
  THB_MINT_LOCAL_PRIVATE_KEY: z.string().regex(/^0x[0-9a-f]{64}$/i),
});

export class LocalThbChain {
  private constructor(
    private readonly provider: JsonRpcProvider,
    private readonly wallet: Wallet,
    private readonly address: string,
    private readonly chainId: bigint,
  ) {}

  get signerAddress() {
    return this.wallet.address;
  }

  static async connect(env: NodeJS.ProcessEnv) {
    const parsed = settings.safeParse(env);
    if (!parsed.success)
      throw new Error('Missing or invalid local THB Worker configuration.');
    const config = parsed.data;
    if (
      env.APP_ENV === 'production' ||
      !['127.0.0.1', 'localhost', '[::1]', 'host.docker.internal'].includes(
        new URL(config.RPC_URL).hostname,
      ) ||
      ![1337, 31337].includes(config.CHAIN_ID)
    ) {
      throw new Error(
        'The THB fixture signer requires a local development chain.',
      );
    }

    const rpc = new FetchRequest(config.RPC_URL);
    rpc.timeout = 7_000;
    const provider = new JsonRpcProvider(rpc, undefined, {
      cacheTimeout: -1,
      batchMaxCount: 1,
    });
    try {
      const address = getAddress(config.THB_CONTRACT_ADDRESS);
      const wallet = new Wallet(config.THB_MINT_LOCAL_PRIVATE_KEY, provider);
      const network = await provider.getNetwork();
      const code = await provider.getCode(address);
      if (
        network.chainId !== BigInt(config.CHAIN_ID) ||
        code === '0x' ||
        keccak256(code) !== config.THB_CONTRACT_RUNTIME_HASH.toLowerCase()
      ) {
        throw new Error(
          'The THB chain or deployed bytecode does not match the local configuration.',
        );
      }
      const read = async (method: string, args: string[] = []) => {
        const data = thb.encodeFunctionData(method, args);
        return thb.decodeFunctionResult(
          method,
          await provider.call({ to: address, data }),
        )[0];
      };
      if ((await read('decimals')) !== 18n) {
        throw new Error('The configured THB deployment must use 18 decimals.');
      }
      if ((await read('isMinter', [wallet.address])) !== true) {
        throw new Error('The configured THB signer does not have MINTER_ROLE.');
      }
      return new LocalThbChain(provider, wallet, address, network.chainId);
    } catch (error) {
      provider.destroy();
      throw error;
    }
  }

  pendingNonce() {
    return this.provider.getTransactionCount(this.wallet.address, 'pending');
  }

  async signMint(recipient: string, amount: bigint, nonce: number) {
    const transaction = await this.wallet.populateTransaction({
      to: this.address,
      data: thb.encodeFunctionData('mint', [recipient, amount]),
      chainId: this.chainId,
      nonce,
    });
    const raw = await this.wallet.signTransaction(transaction);
    return { raw: getBytes(raw), hash: keccak256(raw) };
  }

  async broadcast(raw: Uint8Array, hash: string) {
    const serialized = hexlify(raw);
    const transaction = Transaction.from(serialized);
    if (
      transaction.hash !== hash ||
      transaction.chainId !== this.chainId ||
      transaction.to !== this.address ||
      transaction.from !== this.wallet.address ||
      transaction.value !== 0n ||
      thb.parseTransaction({ data: transaction.data })?.name !== 'mint'
    ) {
      throw new Error(
        'Prepared THB transaction does not match the configured deployment.',
      );
    }
    try {
      await this.provider.broadcastTransaction(serialized);
    } catch (error) {
      // An interrupted send can already have succeeded. Retain the exact signed bytes and hash.
      if (!(await this.provider.getTransaction(hash))) throw error;
    }
  }

  close() {
    this.provider.destroy();
  }
}
