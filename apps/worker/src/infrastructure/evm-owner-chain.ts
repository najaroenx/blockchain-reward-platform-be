import { KMSClient } from '@aws-sdk/client-kms';
import {
  FetchRequest,
  getAddress,
  getBytes,
  hexlify,
  Interface,
  JsonRpcProvider,
  keccak256,
  Signature,
  Transaction,
  Wallet,
} from 'ethers';
import { z } from 'zod';
import {
  KmsSignerAddressMismatch,
  signDigestWithKms,
} from './kms-digest-signer';
const settingsSchema = z.object({
  RPC_URL: z.url({ protocol: /^https?$/ }),
  CHAIN_ID: z.coerce.number().int().positive(),
  CONTRACT_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  CONTRACT_RUNTIME_HASH: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  LOCAL_PRIVATE_KEY: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .optional(),
  KMS_REGION: z.string().min(1).optional(),
});
const rpcTimeoutMs = 7_000;

export class EvmOwnerChain {
  private constructor(
    readonly ownerAddress: string,
    private readonly contractAddress: string,
    private readonly chainId: number,
    private readonly provider: JsonRpcProvider,
    private readonly method: string,
    private readonly abi: Interface,
    private readonly localWallet?: Wallet,
    private readonly kms?: KMSClient,
  ) {}

  static async connect(
    env: NodeJS.ProcessEnv,
    abi: Interface,
    method: string,
    options: {
      allowBesu?: boolean;
      localHosts?: readonly string[];
      expectedDecimals?: bigint;
    } = {},
  ): Promise<EvmOwnerChain> {
    const parsed = settingsSchema.safeParse(env);
    if (!parsed.success) {
      throw new Error(
        'Configure RPC_URL, CHAIN_ID, CONTRACT_ADDRESS and CONTRACT_RUNTIME_HASH for the Contract Worker.',
      );
    }
    const settings = parsed.data;
    const request = new FetchRequest(settings.RPC_URL);
    request.timeout = rpcTimeoutMs;
    const provider = new JsonRpcProvider(request, undefined, {
      batchMaxCount: 1,
      cacheTimeout: -1,
    });
    try {
      const address = getAddress(settings.CONTRACT_ADDRESS);
      const [network, code] = await Promise.all([
        provider.getNetwork(),
        provider.getCode(address),
      ]).catch(() => {
        throw new Error(
          'Contract Worker could not read the configured chain or contract.',
        );
      });
      if (
        network.chainId !== BigInt(settings.CHAIN_ID) ||
        code === '0x' ||
        keccak256(code) !== settings.CONTRACT_RUNTIME_HASH.toLowerCase()
      ) {
        throw new ContractDeploymentMismatch();
      }
      const ownerResult = await provider
        .call({
          to: address,
          data: abi.encodeFunctionData('owner'),
        })
        .catch(() => {
          throw new Error('Contract Worker could not read the contract owner.');
        });
      const owner = getAddress(
        z.string().parse(abi.decodeFunctionResult('owner', ownerResult)[0]),
      );
      if (options.expectedDecimals !== undefined) {
        const result = await provider.call({
          to: address,
          data: abi.encodeFunctionData('decimals'),
        });
        if (
          abi.decodeFunctionResult('decimals', result)[0] !==
          options.expectedDecimals
        )
          throw new Error('Unexpected token decimals.');
      }
      const common = [
        owner,
        address,
        settings.CHAIN_ID,
        provider,
        method,
        abi,
      ] as const;
      const key = settings.LOCAL_PRIVATE_KEY;
      if (key) {
        const localHosts = [
          'localhost',
          '127.0.0.1',
          '[::1]',
          'host.docker.internal',
          ...(options.localHosts ?? []),
        ];
        if (
          env.APP_ENV === 'production' ||
          !localHosts.includes(new URL(settings.RPC_URL).hostname) ||
          !(
            [1337, 31337].includes(settings.CHAIN_ID) ||
            (options.allowBesu && settings.CHAIN_ID === 235)
          )
        ) {
          throw new Error(
            'Contract local private keys require a local development chain.',
          );
        }
        const wallet = new Wallet(key);
        if (wallet.address !== owner) throw new ContractOwnerMismatch();
        return new EvmOwnerChain(...common, wallet);
      }
      if (!settings.KMS_REGION)
        throw new Error('Configure KMS_REGION for the Contract Worker.');
      return new EvmOwnerChain(
        ...common,
        undefined,
        new KMSClient({ region: settings.KMS_REGION, maxAttempts: 1 }),
      );
    } catch (error: unknown) {
      provider.destroy();
      throw error;
    }
  }

  pendingNonce(): Promise<number> {
    return this.provider.getTransactionCount(this.ownerAddress, 'pending');
  }

  async assertOwner() {
    const result = await this.provider.call({
      to: this.contractAddress,
      data: this.abi.encodeFunctionData('owner'),
    });
    if (this.abi.decodeFunctionResult('owner', result)[0] !== this.ownerAddress)
      throw new ContractOwnerMismatch();
  }

  async sign(args: readonly unknown[], nonce: number, keyRef: string) {
    const data = this.abi.encodeFunctionData(this.method, args);
    await this.assertOwner();
    const [fees, gasLimit] = await Promise.all([
      this.provider.getFeeData(),
      this.provider.estimateGas({
        from: this.ownerAddress,
        to: this.contractAddress,
        data,
      }),
    ]);
    if (fees.gasPrice === null)
      throw new Error('Contract RPC did not return a gas price.');
    const transaction = Transaction.from({
      type: 0,
      to: this.contractAddress,
      chainId: this.chainId,
      nonce,
      gasLimit: (gasLimit * 120n) / 100n,
      gasPrice: fees.gasPrice,
      data,
    });
    transaction.signature = this.localWallet
      ? this.localWallet.signingKey.sign(transaction.unsignedHash)
      : await this.signWithKms(transaction.unsignedHash, keyRef);
    return { raw: getBytes(transaction.serialized), hash: transaction.hash };
  }

  private async alreadyAccepted(hash: string) {
    return (
      (await this.provider.getTransaction(hash))?.hash === hash ||
      (await this.provider.getTransactionReceipt(hash))?.hash === hash
    );
  }

  async broadcast(raw: Uint8Array, hash: string): Promise<void> {
    const serialized = hexlify(raw);
    const transaction = Transaction.from(serialized);
    if (
      transaction.hash !== hash ||
      transaction.chainId !== BigInt(this.chainId) ||
      transaction.to !== this.contractAddress ||
      transaction.from !== this.ownerAddress ||
      transaction.value !== 0n ||
      !transaction.data.startsWith(this.abi.getFunction(this.method).selector)
    ) {
      throw new ContractDeploymentMismatch();
    }
    if (await this.alreadyAccepted(hash)) return;
    await this.assertOwner();
    try {
      const submitted = await this.provider.broadcastTransaction(serialized);
      if (submitted.hash !== hash)
        throw new Error('Unexpected Contract transaction hash.');
    } catch (error: unknown) {
      // A crashed Worker may have sent these bytes already. The exact hash proves acceptance.
      if (!(await this.alreadyAccepted(hash))) throw error;
    }
  }

  close(): void {
    this.provider.destroy();
    this.kms?.destroy();
  }

  private async signWithKms(
    digest: string,
    keyRef: string,
  ): Promise<Signature> {
    if (!this.kms)
      throw new Error('Configure KMS_REGION for the Contract Worker.');
    try {
      return await signDigestWithKms(
        this.kms,
        digest,
        keyRef,
        this.ownerAddress,
        rpcTimeoutMs,
      );
    } catch (error: unknown) {
      if (error instanceof KmsSignerAddressMismatch) {
        throw new ContractOwnerMismatch();
      }
      throw error;
    }
  }
}

class ContractOwnerMismatch extends Error {
  constructor() {
    super('The configured signer does not match the Contract contract owner.');
  }
}

class ContractDeploymentMismatch extends Error {
  constructor() {
    super(
      'Contract transaction or runtime bytecode does not match the configured deployment.',
    );
  }
}
