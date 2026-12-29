import { KMSClient } from '@aws-sdk/client-kms';
import {
  CouponAbi,
  MarketplaceAbi,
  MarketplaceUpgradeableAbi,
} from '@app/contracts';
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
import { signDigestWithKms } from '../infrastructure/kms-digest-signer';

const rpcTimeoutMs = 7_000;
const addressPattern = /^0x[0-9a-fA-F]{40}$/;
const privateKeyPattern = /^0x[0-9a-fA-F]{64}$/;
const allowedLocalHosts = [
  'localhost',
  '127.0.0.1',
  '[::1]',
  'host.docker.internal',
  'besu-node',
  'chain',
];
const allowedLocalChainIds = [235, 1337, 31337];

const settingsSchema = z.object({
  APP_ENV: z.string().optional(),
  RPC_URL: z.url({ protocol: /^https?$/ }),
  CHAIN_ID: z.coerce.number().int().positive(),
  MARKETPLACE_CONTRACT_ADDRESS: z.string().regex(addressPattern),
  MARKETPLACE_CONTRACT_ABI: z
    .enum(['Marketplace', 'MarketplaceUpgradeable'])
    .default('Marketplace'),
  MARKETPLACE_CONTRACT_RUNTIME_HASH: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .optional(),
  COUPON_CONTRACT_ADDRESS: z.string().regex(addressPattern),
  THB_CONTRACT_ADDRESS: z.string().regex(addressPattern),
  MARKETPLACE_SELLER_LOCAL_KEYS: z.string().optional(),
  KMS_REGION: z.string().min(1).optional(),
});

export const couponContractInterface = new Interface(CouponAbi);
export const marketplaceContractInterfaces = {
  Marketplace: new Interface(MarketplaceAbi),
  MarketplaceUpgradeable: new Interface(MarketplaceUpgradeableAbi),
} as const;

export function encodeSetApprovalForAll(marketplaceAddress: string): string {
  return couponContractInterface.encodeFunctionData('setApprovalForAll', [
    getAddress(marketplaceAddress),
    true,
  ]);
}

export function encodeListCoupon(
  input: {
    typeId: bigint;
    amount: bigint;
    pricePerUnit: bigint;
    paymentToken: string;
  },
  abiName: 'Marketplace' | 'MarketplaceUpgradeable' = 'Marketplace',
): string {
  return marketplaceContractInterfaces[abiName].encodeFunctionData(
    'listCoupon',
    [
      input.typeId,
      input.amount,
      input.pricePerUnit,
      getAddress(input.paymentToken),
    ],
  );
}

export function encodeDelistCoupon(
  chainListingId: bigint,
  abiName: 'Marketplace' | 'MarketplaceUpgradeable' = 'Marketplace',
): string {
  return marketplaceContractInterfaces[abiName].encodeFunctionData(
    'delistCoupon',
    [chainListingId],
  );
}

export interface MarketplaceChainPort {
  readonly chainId: number;
  readonly marketplaceAddress: string;
  readonly couponAddress: string;
  readonly thbAddress: string;
  readonly marketplaceAbiName: 'Marketplace' | 'MarketplaceUpgradeable';
  pendingNonce(signerAddress: string): Promise<number>;
  hasCode(contractAddress: string): Promise<boolean>;
  signSetApprovalForAll(input: {
    sellerAddress: string;
    nonce: number;
    keyRef: string;
  }): Promise<{ raw: Uint8Array; hash: string }>;
  signListCoupon(input: {
    sellerAddress: string;
    typeId: bigint;
    amount: bigint;
    pricePerUnit: bigint;
    paymentToken: string;
    nonce: number;
    keyRef: string;
  }): Promise<{ raw: Uint8Array; hash: string }>;
  signDelistCoupon(input: {
    sellerAddress: string;
    chainListingId: bigint;
    nonce: number;
    keyRef: string;
  }): Promise<{ raw: Uint8Array; hash: string }>;
  broadcastStep(input: {
    raw: Uint8Array;
    hash: string;
    from: string;
    to: string;
    expectedData: string;
  }): Promise<void>;
  close(): void;
}

export class MarketplaceDeploymentMismatch extends Error {
  constructor(message = 'Marketplace deployment verification failed.') {
    super(message);
  }
}

export class SellerKeyMismatch extends Error {
  constructor(
    message = 'Seller signing key does not match the seller wallet.',
  ) {
    super(message);
  }
}

export function isLocalDevelopmentChain(env: {
  appEnv?: string;
  rpcUrl: string;
  chainId: number;
}): boolean {
  return (
    env.appEnv !== 'production' &&
    allowedLocalHosts.includes(new URL(env.rpcUrl).hostname) &&
    allowedLocalChainIds.includes(env.chainId)
  );
}

function parseLocalKeys(
  raw: string | undefined,
  env: { appEnv?: string; rpcUrl: string; chainId: number },
): Map<string, Wallet> {
  const wallets = new Map<string, Wallet>();
  if (!raw || raw.trim() === '') return wallets;

  if (!isLocalDevelopmentChain(env)) {
    throw new Error(
      'Marketplace local seller private keys require a local development chain.',
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('MARKETPLACE_SELLER_LOCAL_KEYS must be valid JSON.');
  }
  const map = z
    .record(z.string(), z.string().regex(privateKeyPattern))
    .parse(parsed);
  for (const [key, privateKey] of Object.entries(map)) {
    const wallet = new Wallet(privateKey);
    const normalizedKey = addressPattern.test(key) ? key.toLowerCase() : key;
    if (
      addressPattern.test(key) &&
      wallet.address.toLowerCase() !== normalizedKey
    ) {
      throw new SellerKeyMismatch();
    }
    wallets.set(normalizedKey, wallet);
    wallets.set(wallet.address.toLowerCase(), wallet);
  }
  return wallets;
}

export class EvmMarketplaceChain implements MarketplaceChainPort {
  private constructor(
    readonly chainId: number,
    readonly marketplaceAddress: string,
    readonly couponAddress: string,
    readonly thbAddress: string,
    readonly marketplaceAbiName: 'Marketplace' | 'MarketplaceUpgradeable',
    private readonly marketplaceAbi: Interface,
    private readonly provider: JsonRpcProvider,
    private readonly localWallets: ReadonlyMap<string, Wallet>,
    private readonly kms?: KMSClient,
  ) {}

  static async connect(env: NodeJS.ProcessEnv): Promise<EvmMarketplaceChain> {
    const parsed = settingsSchema.safeParse(env);
    if (!parsed.success) {
      throw new Error(
        'Configure RPC_URL, CHAIN_ID, MARKETPLACE_CONTRACT_ADDRESS, COUPON_CONTRACT_ADDRESS, and THB_CONTRACT_ADDRESS for the Marketplace Worker.',
      );
    }
    const settings = parsed.data;
    const localWallets = parseLocalKeys(
      settings.MARKETPLACE_SELLER_LOCAL_KEYS,
      {
        appEnv: settings.APP_ENV,
        rpcUrl: settings.RPC_URL,
        chainId: settings.CHAIN_ID,
      },
    );
    if (localWallets.size === 0 && !settings.KMS_REGION) {
      throw new Error(
        'Configure KMS_REGION or local seller keys for the Marketplace Worker.',
      );
    }

    const request = new FetchRequest(settings.RPC_URL);
    request.timeout = rpcTimeoutMs;
    const provider = new JsonRpcProvider(request, undefined, {
      batchMaxCount: 1,
      cacheTimeout: -1,
    });
    const marketplaceAbi =
      marketplaceContractInterfaces[settings.MARKETPLACE_CONTRACT_ABI];

    try {
      const marketplaceAddress = getAddress(
        settings.MARKETPLACE_CONTRACT_ADDRESS,
      ).toLowerCase();
      const couponAddress = getAddress(
        settings.COUPON_CONTRACT_ADDRESS,
      ).toLowerCase();
      const thbAddress = getAddress(
        settings.THB_CONTRACT_ADDRESS,
      ).toLowerCase();

      const [network, marketCode, couponCode, thbCode] = await Promise.all([
        provider.getNetwork(),
        provider.getCode(marketplaceAddress),
        provider.getCode(couponAddress),
        provider.getCode(thbAddress),
      ]).catch(() => {
        throw new Error(
          'Marketplace Worker could not read the configured chain or contracts.',
        );
      });

      if (
        network.chainId !== BigInt(settings.CHAIN_ID) ||
        marketCode === '0x' ||
        couponCode === '0x' ||
        thbCode === '0x' ||
        (settings.MARKETPLACE_CONTRACT_RUNTIME_HASH &&
          keccak256(marketCode) !==
            settings.MARKETPLACE_CONTRACT_RUNTIME_HASH.toLowerCase())
      ) {
        throw new MarketplaceDeploymentMismatch();
      }

      const [linkedCouponRaw, linkedThbRaw] = await Promise.all([
        provider.call({
          to: marketplaceAddress,
          data: marketplaceAbi.encodeFunctionData('couponContract'),
        }),
        provider.call({
          to: marketplaceAddress,
          data: marketplaceAbi.encodeFunctionData('thbToken'),
        }),
      ]).catch(() => {
        throw new MarketplaceDeploymentMismatch(
          'Marketplace Worker could not verify linked Coupon and THB contracts.',
        );
      });

      const linkedCoupon = getAddress(
        String(
          marketplaceAbi.decodeFunctionResult(
            'couponContract',
            linkedCouponRaw,
          )[0],
        ),
      ).toLowerCase();
      const linkedThb = getAddress(
        String(
          marketplaceAbi.decodeFunctionResult('thbToken', linkedThbRaw)[0],
        ),
      ).toLowerCase();

      if (linkedCoupon !== couponAddress || linkedThb !== thbAddress) {
        throw new MarketplaceDeploymentMismatch(
          'Marketplace contract links do not match COUPON_CONTRACT_ADDRESS and THB_CONTRACT_ADDRESS.',
        );
      }

      return new EvmMarketplaceChain(
        settings.CHAIN_ID,
        marketplaceAddress,
        couponAddress,
        thbAddress,
        settings.MARKETPLACE_CONTRACT_ABI,
        marketplaceAbi,
        provider,
        localWallets,
        settings.KMS_REGION
          ? new KMSClient({ region: settings.KMS_REGION, maxAttempts: 1 })
          : undefined,
      );
    } catch (error: unknown) {
      provider.destroy();
      throw error;
    }
  }

  pendingNonce(signerAddress: string): Promise<number> {
    return this.provider.getTransactionCount(
      getAddress(signerAddress),
      'pending',
    );
  }

  async hasCode(contractAddress: string): Promise<boolean> {
    const code = await this.provider.getCode(getAddress(contractAddress));
    return code !== '0x';
  }

  async signSetApprovalForAll(input: {
    sellerAddress: string;
    nonce: number;
    keyRef: string;
  }): Promise<{ raw: Uint8Array; hash: string }> {
    const data = encodeSetApprovalForAll(this.marketplaceAddress);
    return this.signTransaction({
      from: input.sellerAddress,
      to: this.couponAddress,
      data,
      nonce: input.nonce,
      keyRef: input.keyRef,
    });
  }

  async signListCoupon(input: {
    sellerAddress: string;
    typeId: bigint;
    amount: bigint;
    pricePerUnit: bigint;
    paymentToken: string;
    nonce: number;
    keyRef: string;
  }): Promise<{ raw: Uint8Array; hash: string }> {
    if (!(await this.hasCode(input.paymentToken))) {
      throw new MarketplaceDeploymentMismatch(
        'Payment token contract has no deployed bytecode.',
      );
    }
    const data = encodeListCoupon(
      {
        typeId: input.typeId,
        amount: input.amount,
        pricePerUnit: input.pricePerUnit,
        paymentToken: input.paymentToken,
      },
      this.marketplaceAbiName,
    );
    return this.signTransaction({
      from: input.sellerAddress,
      to: this.marketplaceAddress,
      data,
      nonce: input.nonce,
      keyRef: input.keyRef,
    });
  }

  async signDelistCoupon(input: {
    sellerAddress: string;
    chainListingId: bigint;
    nonce: number;
    keyRef: string;
  }): Promise<{ raw: Uint8Array; hash: string }> {
    const data = encodeDelistCoupon(
      input.chainListingId,
      this.marketplaceAbiName,
    );
    return this.signTransaction({
      from: input.sellerAddress,
      to: this.marketplaceAddress,
      data,
      nonce: input.nonce,
      keyRef: input.keyRef,
    });
  }

  async broadcastStep(input: {
    raw: Uint8Array;
    hash: string;
    from: string;
    to: string;
    expectedData: string;
  }): Promise<void> {
    const serialized = hexlify(input.raw);
    const transaction = Transaction.from(serialized);
    if (
      transaction.hash !== input.hash ||
      transaction.chainId !== BigInt(this.chainId) ||
      transaction.to?.toLowerCase() !== input.to.toLowerCase() ||
      transaction.from?.toLowerCase() !== input.from.toLowerCase() ||
      transaction.value !== 0n ||
      transaction.data !== input.expectedData
    ) {
      throw new MarketplaceDeploymentMismatch(
        'Signed listing step transaction does not match expected call.',
      );
    }
    if (await this.alreadyAccepted(input.hash)) return;
    try {
      const submitted = await this.provider.broadcastTransaction(serialized);
      if (submitted.hash !== input.hash) {
        throw new Error('Unexpected Marketplace step transaction hash.');
      }
    } catch (error: unknown) {
      if (!(await this.alreadyAccepted(input.hash))) throw error;
    }
  }

  close(): void {
    this.provider.destroy();
    this.kms?.destroy();
  }

  private async alreadyAccepted(hash: string): Promise<boolean> {
    return (
      (await this.provider.getTransaction(hash))?.hash === hash ||
      (await this.provider.getTransactionReceipt(hash))?.hash === hash
    );
  }

  private async signTransaction(input: {
    from: string;
    to: string;
    data: string;
    nonce: number;
    keyRef: string;
  }): Promise<{ raw: Uint8Array; hash: string }> {
    const fromChecksum = getAddress(input.from);
    const toChecksum = getAddress(input.to);
    const [fees, gasLimit] = await Promise.all([
      this.provider.getFeeData(),
      this.provider.estimateGas({
        from: fromChecksum,
        to: toChecksum,
        data: input.data,
      }),
    ]);
    if (fees.gasPrice === null) {
      throw new Error('Marketplace RPC did not return a gas price.');
    }
    const transaction = Transaction.from({
      type: 0,
      to: toChecksum,
      chainId: this.chainId,
      nonce: input.nonce,
      gasLimit: (gasLimit * 120n) / 100n,
      gasPrice: fees.gasPrice,
      data: input.data,
    });
    transaction.signature = await this.signDigest(
      transaction.unsignedHash,
      fromChecksum,
      input.keyRef,
    );
    const hash = transaction.hash;
    if (!hash) {
      throw new Error('Signed Marketplace transaction produced no hash.');
    }
    return { raw: getBytes(transaction.serialized), hash };
  }

  private async signDigest(
    digest: string,
    expectedFrom: string,
    keyRef: string,
  ): Promise<Signature> {
    const local =
      this.localWallets.get(keyRef) ??
      this.localWallets.get(expectedFrom.toLowerCase());
    if (local) {
      if (local.address.toLowerCase() !== expectedFrom.toLowerCase()) {
        throw new SellerKeyMismatch();
      }
      return local.signingKey.sign(digest);
    }
    if (!this.kms) {
      throw new SellerKeyMismatch(
        'No KMS client or matching local seller key configured.',
      );
    }
    return signDigestWithKms(
      this.kms,
      digest,
      keyRef,
      expectedFrom,
      rpcTimeoutMs,
    );
  }
}

export function connectMarketplaceChain(
  env: NodeJS.ProcessEnv,
): Promise<EvmMarketplaceChain> {
  return EvmMarketplaceChain.connect(env);
}
