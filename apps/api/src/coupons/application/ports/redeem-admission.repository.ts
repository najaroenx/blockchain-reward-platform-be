import { z } from 'zod';
import { VerifiedToken } from '../../../auth/application/ports/token-verifier.port';
import { redeemAmount, redeemTypeIdSchema } from '../../domain/redeem-type';

export interface RedeemDeployment {
  readonly chainId: string;
  readonly couponContractAddress: string;
}

export const redeemAcceptedSchema = z.strictObject({
  operationId: z.string().min(1),
  status: z.literal('PENDING'),
  typeId: redeemTypeIdSchema,
  amount: z.literal(redeemAmount),
});

export type RedeemAccepted = z.infer<typeof redeemAcceptedSchema>;

export interface RedeemAdmission {
  readonly identity: VerifiedToken;
  readonly deployment: RedeemDeployment;
  readonly typeId: string;
  readonly idempotencyKey: string;
}

export abstract class RedeemAdmissionRepository {
  abstract admit(request: RedeemAdmission): Promise<RedeemAccepted>;
}
