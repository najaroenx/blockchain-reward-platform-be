import { KMSClient, SignCommand } from '@aws-sdk/client-kms';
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
  SigningKey,
  toBeHex,
  Transaction,
  Wallet,
} from 'ethers';
import { z } from 'zod';
import {
  CouponTypeChain,
  CouponTypeDefinition,
} from '../application/coupon-type-chain.port';

const couponAbi = new Interface([
  'function owner() view returns (address)',
  'function createCouponType(string name, uint256 startDate, uint256 expireDate) returns (uint256)',
]);
const settingsSchema = z.object({
  RPC_URL: z.url({ protocol: /^https?$/ }),
  CHAIN_ID: z.coerce.number().int().positive(),
  COUPON_CONTRACT_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  COUPON_CONTRACT_RUNTIME_HASH: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  COUPON_WORKER_LOCAL_PRIVATE_KEY: z
    .string()
    .regex(/^0x[0-9a-fA-F]{64}$/)
    .optional(),
  KMS_REGION: z.string().min(1).optional(),
});
const rpcTimeoutMs = 7_000;
const curveOrder =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

export class EvmCouponTypeChain implements CouponTypeChain {
  private constructor(
    readonly ownerAddress: string,
    private readonly couponAddress: string,
    private readonly chainId: number,
    private readonly provider: JsonRpcProvider,
    private readonly localWallet?: Wallet,
    private readonly kms?: KMSClient,
  ) {}

  static async connect(env: NodeJS.ProcessEnv): Promise<EvmCouponTypeChain> {
    const parsed = settingsSchema.safeParse(env);
    if (!parsed.success) {
      throw new Error(
        'Configure RPC_URL, CHAIN_ID, COUPON_CONTRACT_ADDRESS and COUPON_CONTRACT_RUNTIME_HASH for the Coupon Worker.',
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
      const address = getAddress(settings.COUPON_CONTRACT_ADDRESS);
      const [network, code] = await Promise.all([
        provider.getNetwork(),
        provider.getCode(address),
      ]).catch(() => {
        throw new Error(
          'Coupon Worker could not read the configured chain or contract.',
        );
      });
      if (
        network.chainId !== BigInt(settings.CHAIN_ID) ||
        code === '0x' ||
        keccak256(code) !== settings.COUPON_CONTRACT_RUNTIME_HASH.toLowerCase()
      ) {
        throw new CouponDeploymentMismatch();
      }
      const ownerResult = await provider
        .call({
          to: address,
          data: couponAbi.encodeFunctionData('owner'),
        })
        .catch(() => {
          throw new Error('Coupon Worker could not read the contract owner.');
        });
      const owner = getAddress(
        z
          .string()
          .parse(couponAbi.decodeFunctionResult('owner', ownerResult)[0]),
      );
      const common = [owner, address, settings.CHAIN_ID, provider] as const;
      const key = settings.COUPON_WORKER_LOCAL_PRIVATE_KEY;
      if (key) {
        const localHosts = [
          'localhost',
          '127.0.0.1',
          '[::1]',
          'host.docker.internal',
          'besu-node',
          'chain',
        ];
        if (
          env.APP_ENV === 'production' ||
          !localHosts.includes(new URL(settings.RPC_URL).hostname) ||
          ![235, 1337, 31337].includes(settings.CHAIN_ID)
        ) {
          throw new Error(
            'Coupon local private keys require a local development chain.',
          );
        }
        const wallet = new Wallet(key);
        if (wallet.address !== owner) throw new CouponOwnerMismatch();
        return new EvmCouponTypeChain(...common, wallet);
      }
      if (!settings.KMS_REGION)
        throw new Error('Configure KMS_REGION for the Coupon Worker.');
      return new EvmCouponTypeChain(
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

  async signCreate(
    coupon: CouponTypeDefinition,
    nonce: number,
    keyRef: string,
  ) {
    const data = couponAbi.encodeFunctionData('createCouponType', [
      coupon.name,
      coupon.startDate,
      coupon.expireDate,
    ]);
    const [fees, gasLimit] = await Promise.all([
      this.provider.getFeeData(),
      this.provider.estimateGas({
        from: this.ownerAddress,
        to: this.couponAddress,
        data,
      }),
    ]);
    if (fees.gasPrice === null)
      throw new Error('Coupon RPC did not return a gas price.');
    const transaction = Transaction.from({
      type: 0,
      to: this.couponAddress,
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

  async broadcast(raw: Uint8Array, hash: string): Promise<void> {
    const serialized = hexlify(raw);
    const transaction = Transaction.from(serialized);
    if (
      transaction.hash !== hash ||
      transaction.chainId !== BigInt(this.chainId) ||
      transaction.to !== this.couponAddress ||
      transaction.from !== this.ownerAddress ||
      transaction.value !== 0n ||
      !transaction.data.startsWith(
        couponAbi.getFunction('createCouponType').selector,
      )
    ) {
      throw new CouponDeploymentMismatch();
    }
    try {
      const submitted = await this.provider.broadcastTransaction(serialized);
      if (submitted.hash !== hash)
        throw new Error('Unexpected Coupon transaction hash.');
    } catch (error: unknown) {
      // A crashed Worker may have sent these bytes already. The exact hash proves acceptance.
      if (!(await this.provider.getTransaction(hash))) throw error;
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
    const result = await this.kms.send(
      new SignCommand({
        KeyId: keyRef,
        Message: getBytes(digest),
        MessageType: 'DIGEST',
        SigningAlgorithm: 'ECDSA_SHA_256',
      }),
      { abortSignal: AbortSignal.timeout(rpcTimeoutMs) },
    );
    if (!result.Signature) throw new Error('KMS returned no Coupon signature.');
    const { r, s } = readDerSignature(result.Signature);
    const lowS = s > curveOrder / 2n ? curveOrder - s : s;
    for (const yParity of [0, 1] as const) {
      const signature = Signature.from({
        r: toBeHex(r, 32),
        s: toBeHex(lowS, 32),
        yParity,
      });
      const recovered = SigningKey.recoverPublicKey(digest, signature);
      if (computeAddress(recovered) === this.ownerAddress) return signature;
    }
    throw new CouponOwnerMismatch();
  }
}

function readDerSignature(bytes: Uint8Array) {
  function readInteger(offset: number) {
    const length = bytes[offset + 1];
    const start = offset + 2;
    const end = start + length;
    if (
      bytes[offset] !== 2 ||
      length < 1 ||
      length > 33 ||
      end > bytes.length
    ) {
      throw new Error('Invalid KMS ECDSA integer.');
    }
    const value = BigInt(hexlify(bytes.subarray(start, end)));
    if ((bytes[start] & 0x80) !== 0 || value === 0n || value >= curveOrder) {
      throw new Error('Invalid KMS ECDSA coordinate.');
    }
    return { value, end };
  }
  if (bytes.length < 8 || bytes[0] !== 0x30 || bytes[1] !== bytes.length - 2) {
    throw new Error('Invalid KMS ECDSA signature.');
  }
  const r = readInteger(2);
  const s = readInteger(r.end);
  if (s.end !== bytes.length)
    throw new Error('Invalid KMS ECDSA signature length.');
  return { r: r.value, s: s.value };
}

class CouponOwnerMismatch extends Error {
  constructor() {
    super('The configured signer does not match the Coupon contract owner.');
  }
}

class CouponDeploymentMismatch extends Error {
  constructor() {
    super(
      'Coupon transaction or runtime bytecode does not match the configured deployment.',
    );
  }
}
