import { GetPublicKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import {
  computeAddress,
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
  normalizeKmsKeyId,
  signDigestWithKms,
} from '../infrastructure/kms-digest-signer';
import {
  encodeSetApprovalForAll,
  isLocalDevelopmentChain,
  marketplaceContractInterfaces,
} from '../listings/marketplace-chain';

const rpcTimeoutMs = 7_000;
const addressSchema = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const hash32Schema = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

const settingsSchema = z.object({
  APP_ENV: z.string().optional(),
  RPC_URL: z.url({ protocol: /^https?$/ }),
  CHAIN_ID: z.coerce.number().int().positive(),
  MARKETPLACE_CONTRACT_ADDRESS: addressSchema,
  MARKETPLACE_CONTRACT_ABI: z
    .enum(['Marketplace', 'MarketplaceUpgradeable'])
    .default('Marketplace'),
  MARKETPLACE_CONTRACT_RUNTIME_HASH: hash32Schema.optional(),
  COUPON_CONTRACT_ADDRESS: addressSchema,
  KMS_REGION: z.string().min(1),
  MERCHANT_PROVISION_OWNER_KMS_KEY_ID: z.string().min(1).optional(),
  MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY: hash32Schema.optional(),
});

export interface SignedTransaction {
  raw: Uint8Array;
  hash: string;
}

export interface MerchantProvisionCall {
  readonly from: string;
  readonly to: string;
  readonly data: string;
}

export interface MerchantProvisionChainPort {
  readonly ownerAddress: string;
  readonly ownerKeyRef: string;
  whitelistCall(walletAddress: string): MerchantProvisionCall;
  approvalCall(walletAddress: string): MerchantProvisionCall;
  pendingNonce(signerAddress: string): Promise<number>;
  signWhitelist(
    walletAddress: string,
    nonce: number,
  ): Promise<SignedTransaction>;
  signApproval(
    walletAddress: string,
    nonce: number,
    keyRef: string,
  ): Promise<SignedTransaction>;
  broadcast(
    signed: SignedTransaction,
    expected: MerchantProvisionCall,
  ): Promise<void>;
  close(): void;
}

export class MerchantProvisionDeploymentMismatch extends Error {
  readonly name = 'MerchantProvisionDeploymentMismatch';
}

export class MerchantProvisionOwnerMismatch extends Error {
  readonly name = 'MerchantProvisionOwnerMismatch';

  constructor() {
    super('The configured platform owner key does not own the Marketplace.');
  }
}

export class MerchantWalletInsufficientGasError extends Error {
  readonly name = 'MerchantWalletInsufficientGasError';

  constructor(walletAddress: string) {
    super(
      `Merchant wallet ${walletAddress} cannot pay for gas. Merchant provisioning requires a zero-gas chain or a funded wallet.`,
    );
  }
}

type OwnerSigner =
  | { readonly kind: 'local'; readonly wallet: Wallet }
  | { readonly kind: 'kms'; readonly keyId: string };

async function kmsKeyAddress(kms: KMSClient, keyId: string): Promise<string> {
  const { PublicKey } = await kms.send(
    new GetPublicKeyCommand({ KeyId: normalizeKmsKeyId(keyId) }),
    { abortSignal: AbortSignal.timeout(rpcTimeoutMs) },
  );
  // An uncompressed secp256k1 point is the last 65 bytes of its SPKI encoding.
  if (!PublicKey || PublicKey.length < 65) {
    throw new Error('KMS returned no platform owner public key.');
  }
  return computeAddress(hexlify(PublicKey.slice(-65)));
}

export class EvmMerchantProvisionChain implements MerchantProvisionChainPort {
  private constructor(
    private readonly chainId: number,
    private readonly marketplaceAddress: string,
    private readonly couponAddress: string,
    readonly ownerAddress: string,
    private readonly marketplaceAbi: Interface,
    private readonly provider: JsonRpcProvider,
    private readonly kms: KMSClient,
    private readonly owner: OwnerSigner,
  ) {}

  static async connect(
    env: NodeJS.ProcessEnv,
  ): Promise<EvmMerchantProvisionChain> {
    const parsed = settingsSchema.safeParse(env);
    if (!parsed.success) {
      const names = parsed.error.issues.map((issue) => issue.path.join('.'));
      throw new Error(
        `Merchant provisioning Worker has missing or invalid settings: ${names.join(
          ', ',
        )}.`,
      );
    }
    const settings = parsed.data;
    const localKey = settings.MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY;
    const kmsKeyId = settings.MERCHANT_PROVISION_OWNER_KMS_KEY_ID;
    if (!localKey === !kmsKeyId) {
      throw new Error(
        'Set exactly one of MERCHANT_PROVISION_OWNER_KMS_KEY_ID and MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY.',
      );
    }
    if (
      localKey &&
      !isLocalDevelopmentChain({
        appEnv: settings.APP_ENV,
        rpcUrl: settings.RPC_URL,
        chainId: settings.CHAIN_ID,
      })
    ) {
      throw new Error(
        'MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY requires a local development chain.',
      );
    }

    const request = new FetchRequest(settings.RPC_URL);
    request.timeout = rpcTimeoutMs;
    const provider = new JsonRpcProvider(request, undefined, {
      batchMaxCount: 1,
      cacheTimeout: -1,
    });
    const kms = new KMSClient({ region: settings.KMS_REGION, maxAttempts: 1 });
    try {
      const marketplace = settings.MARKETPLACE_CONTRACT_ADDRESS.toLowerCase();
      const coupon = settings.COUPON_CONTRACT_ADDRESS.toLowerCase();
      const abi =
        marketplaceContractInterfaces[settings.MARKETPLACE_CONTRACT_ABI];
      const [network, marketplaceCode, couponCode] = await Promise.all([
        provider.getNetwork(),
        provider.getCode(marketplace),
        provider.getCode(coupon),
      ]).catch(() => {
        throw new Error(
          'Merchant provisioning Worker could not read the configured chain or contracts.',
        );
      });
      const runtimeHash = settings.MARKETPLACE_CONTRACT_RUNTIME_HASH;
      if (
        network.chainId !== BigInt(settings.CHAIN_ID) ||
        marketplaceCode === '0x' ||
        couponCode === '0x' ||
        (runtimeHash &&
          keccak256(marketplaceCode) !== runtimeHash.toLowerCase())
      ) {
        throw new MerchantProvisionDeploymentMismatch(
          'Chain ID or contract bytecode does not match the configured deployment.',
        );
      }

      const readAddress = async (method: 'owner' | 'couponContract') => {
        const result = await provider
          .call({ to: marketplace, data: abi.encodeFunctionData(method) })
          .catch(() => {
            throw new MerchantProvisionDeploymentMismatch(
              `Could not read Marketplace.${method}().`,
            );
          });
        return String(abi.decodeFunctionResult(method, result)[0]);
      };
      const [ownerAddress, linkedCoupon] = await Promise.all([
        readAddress('owner'),
        readAddress('couponContract'),
      ]);
      if (linkedCoupon.toLowerCase() !== coupon) {
        throw new MerchantProvisionDeploymentMismatch(
          'Marketplace.couponContract() does not match COUPON_CONTRACT_ADDRESS.',
        );
      }

      const owner: OwnerSigner = localKey
        ? { kind: 'local', wallet: new Wallet(localKey) }
        : { kind: 'kms', keyId: kmsKeyId };
      const signerAddress =
        owner.kind === 'local'
          ? owner.wallet.address
          : await kmsKeyAddress(kms, owner.keyId);
      if (signerAddress !== getAddress(ownerAddress)) {
        throw new MerchantProvisionOwnerMismatch();
      }

      return new EvmMerchantProvisionChain(
        settings.CHAIN_ID,
        marketplace,
        coupon,
        ownerAddress.toLowerCase(),
        abi,
        provider,
        kms,
        owner,
      );
    } catch (error: unknown) {
      provider.destroy();
      kms.destroy();
      throw error;
    }
  }

  get ownerKeyRef(): string {
    return this.owner.kind === 'kms'
      ? this.owner.keyId
      : 'local/marketplace-owner';
  }

  whitelistCall(walletAddress: string): MerchantProvisionCall {
    return {
      from: this.ownerAddress,
      to: this.marketplaceAddress,
      data: this.marketplaceAbi.encodeFunctionData('addToWhitelist', [
        getAddress(walletAddress),
      ]),
    };
  }

  approvalCall(walletAddress: string): MerchantProvisionCall {
    return {
      from: walletAddress,
      to: this.couponAddress,
      data: encodeSetApprovalForAll(this.marketplaceAddress),
    };
  }

  pendingNonce(signerAddress: string): Promise<number> {
    return this.provider.getTransactionCount(signerAddress, 'pending');
  }

  async signWhitelist(
    walletAddress: string,
    nonce: number,
  ): Promise<SignedTransaction> {
    const transaction = await this.buildTransaction(
      this.whitelistCall(walletAddress),
      nonce,
    );
    transaction.signature =
      this.owner.kind === 'local'
        ? this.owner.wallet.signingKey.sign(transaction.unsignedHash)
        : await this.signWithKms(
            transaction.unsignedHash,
            this.owner.keyId,
            this.ownerAddress,
          );
    return serialize(transaction);
  }

  async signApproval(
    walletAddress: string,
    nonce: number,
    keyRef: string,
  ): Promise<SignedTransaction> {
    const transaction = await this.buildTransaction(
      this.approvalCall(walletAddress),
      nonce,
    );
    const maxFee = transaction.gasLimit * transaction.gasPrice;
    if (
      maxFee > 0n &&
      (await this.provider.getBalance(walletAddress)) < maxFee
    ) {
      throw new MerchantWalletInsufficientGasError(walletAddress);
    }
    transaction.signature = await this.signWithKms(
      transaction.unsignedHash,
      keyRef,
      walletAddress,
    );
    return serialize(transaction);
  }

  async broadcast(
    signed: SignedTransaction,
    expected: MerchantProvisionCall,
  ): Promise<void> {
    const serialized = hexlify(signed.raw);
    const transaction = Transaction.from(serialized);
    if (
      transaction.hash !== signed.hash ||
      transaction.chainId !== BigInt(this.chainId) ||
      transaction.from?.toLowerCase() !== expected.from ||
      transaction.to?.toLowerCase() !== expected.to ||
      transaction.data !== expected.data ||
      transaction.value !== 0n
    ) {
      throw new MerchantProvisionDeploymentMismatch(
        'Signed transaction does not match the expected provisioning call.',
      );
    }
    if (await this.alreadyAccepted(signed.hash)) return;
    try {
      await this.provider.broadcastTransaction(serialized);
    } catch (error: unknown) {
      // A crashed Worker may have sent these bytes already. The exact hash proves acceptance.
      if (!(await this.alreadyAccepted(signed.hash))) throw error;
    }
  }

  close(): void {
    this.provider.destroy();
    this.kms.destroy();
  }

  private async alreadyAccepted(hash: string): Promise<boolean> {
    return (
      (await this.provider.getTransaction(hash)) !== null ||
      (await this.provider.getTransactionReceipt(hash)) !== null
    );
  }

  private async buildTransaction(
    call: MerchantProvisionCall,
    nonce: number,
  ): Promise<Transaction> {
    const [gasPrice, gasLimit] = await Promise.all([
      // Unlike getFeeData(), this rejects when the RPC fails instead of hiding it as null.
      this.provider.send('eth_gasPrice', []).then(BigInt),
      this.provider.estimateGas({ ...call }),
    ]);
    return Transaction.from({
      type: 0,
      to: getAddress(call.to),
      chainId: this.chainId,
      nonce,
      gasLimit: (gasLimit * 120n) / 100n,
      gasPrice,
      data: call.data,
    });
  }

  private signWithKms(
    digest: string,
    keyRef: string,
    expectedAddress: string,
  ): Promise<Signature> {
    return signDigestWithKms(
      this.kms,
      digest,
      keyRef,
      expectedAddress,
      rpcTimeoutMs,
    );
  }
}

function serialize(transaction: Transaction): SignedTransaction {
  if (!transaction.hash) {
    throw new Error('Signed provisioning transaction produced no hash.');
  }
  return { raw: getBytes(transaction.serialized), hash: transaction.hash };
}
