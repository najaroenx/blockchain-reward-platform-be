import { Injectable } from '@nestjs/common';
import { ApiEnv, extractPublicKeyPemBlocks } from './env.schema';

@Injectable()
export class ConfigService {
  constructor(private readonly env: ApiEnv) {}

  get databaseUrl(): string {
    return this.env.DATABASE_URL;
  }

  get logLevel(): ApiEnv['LOG_LEVEL'] {
    return this.env.LOG_LEVEL;
  }

  get environment(): ApiEnv['APP_ENV'] {
    return this.env.APP_ENV;
  }

  get pointTypeAdmissionEnabled(): boolean {
    return this.env.POINT_TYPE_ADMISSION_ENABLED === 'true';
  }

  get depositLimits() {
    return {
      min: this.env.DEPOSIT_MIN_SATANG,
      max: this.env.DEPOSIT_MAX_SATANG,
    };
  }

  get depositCheckoutRateLimit() {
    return {
      limit: this.env.DEPOSIT_CHECKOUT_RATE_LIMIT,
      windowSeconds: this.env.DEPOSIT_CHECKOUT_RATE_WINDOW_SECONDS,
    };
  }

  get host(): string {
    return this.env.HOST;
  }

  get port(): number {
    return this.env.PORT;
  }

  get operationsReadEnabled(): boolean {
    return this.env.OPERATIONS_READ_ENABLED === 'true';
  }

  get trustedProxyAddresses(): string[] {
    return this.env.TRUSTED_PROXY_ADDRESSES;
  }

  get loginIpLimit(): number {
    return this.env.LOGIN_IP_LIMIT;
  }

  get loginIpWindowSeconds(): number {
    return this.env.LOGIN_IP_WINDOW_SECONDS;
  }

  get authAccessTokenTtlSeconds(): number {
    return this.env.AUTH_ACCESS_TOKEN_TTL_SECONDS;
  }

  get merchantWalletKmsRegion(): string | undefined {
    return this.env.MERCHANT_WALLET_KMS_REGION;
  }

  get merchantSignupIpLimit(): number {
    return this.env.MERCHANT_SIGNUP_IP_LIMIT;
  }

  get authSigningKeyId(): string | undefined {
    return this.env.AUTH_SIGNING_KEY_ID;
  }

  get authSigningKmsRegion(): string | undefined {
    return this.env.AUTH_SIGNING_KMS_REGION;
  }

  get authVerifyingKeyIds(): readonly string[] {
    const signingKeyId = this.env.AUTH_SIGNING_KEY_ID;
    return (this.env.AUTH_VERIFYING_KEY_IDS ?? []).filter(
      (keyId) => keyId !== signingKeyId,
    );
  }

  get authSigningPrivateKeyPem(): string | undefined {
    return this.env.AUTH_SIGNING_PRIVATE_KEY_PEM;
  }

  get authVerifyingPublicKeysPem(): readonly string[] {
    const raw = this.env.AUTH_VERIFYING_PUBLIC_KEYS_PEM;
    if (raw === undefined) {
      return [];
    }
    const blocks = extractPublicKeyPemBlocks(raw);
    if (!blocks) {
      throw new Error(
        'AUTH_VERIFYING_PUBLIC_KEYS_PEM must contain one or more PEM PUBLIC KEY blocks',
      );
    }
    return blocks;
  }

  get authVaultTransit():
    | {
        addr: string;
        token: string;
        keyName: string;
        signingVersion?: number;
        verifyingVersions?: readonly number[];
      }
    | undefined {
    const addr = this.env.AUTH_VAULT_ADDR;
    const token = this.env.AUTH_VAULT_TOKEN;
    const keyName = this.env.AUTH_VAULT_TRANSIT_KEY;
    if (!addr || !token || !keyName) {
      return undefined;
    }
    return {
      addr,
      token,
      keyName,
      ...(this.env.AUTH_VAULT_SIGNING_VERSION !== undefined
        ? { signingVersion: this.env.AUTH_VAULT_SIGNING_VERSION }
        : {}),
      ...(this.env.AUTH_VAULT_VERIFYING_VERSIONS !== undefined
        ? { verifyingVersions: this.env.AUTH_VAULT_VERIFYING_VERSIONS }
        : {}),
    };
  }

  get authTokenBinding() {
    const issuer = this.env.AUTH_JWT_ISSUER;
    const audience = this.env.AUTH_JWT_AUDIENCE;
    return issuer && audience ? { issuer, audience } : undefined;
  }

  get couponRedeemDeployment() {
    const chainId = this.env.COUPON_REDEEM_CHAIN_ID;
    const couponContractAddress = this.env.COUPON_REDEEM_CONTRACT_ADDRESS;
    return this.env.COUPON_REDEEM_ENABLED === 'true' &&
      chainId &&
      couponContractAddress
      ? { chainId, couponContractAddress: couponContractAddress.toLowerCase() }
      : null;
  }

  get couponRedeemRateLimit() {
    return {
      limit: this.env.COUPON_REDEEM_RATE_LIMIT,
      windowSeconds: this.env.COUPON_REDEEM_RATE_WINDOW_SECONDS,
    };
  }
}
