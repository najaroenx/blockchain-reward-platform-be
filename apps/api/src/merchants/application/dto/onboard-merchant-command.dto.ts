export interface OnboardMerchantCommand {
  readonly idempotencyKey: string | undefined;
  readonly name: string;
  readonly admin: {
    readonly email: string;
    readonly password: string;
    readonly displayName: string;
  };
}

export interface OnboardMerchantOutcome {
  readonly httpStatus: number;
  readonly body: Record<string, unknown>;
}
