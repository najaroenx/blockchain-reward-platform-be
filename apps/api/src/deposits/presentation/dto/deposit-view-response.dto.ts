/** Shape only, from the FEAT-12 dev pack's `MintView`/`ReversalView`/`DepositView` schemas. */
export class MintViewDto {
  operationId: string;
  amountBase: string;
  txHash: string | null;
  mintedBlock: number | null;
}

export class ReversalViewDto {
  amountBase: string;
  outcome: 'BURNED' | 'MANUAL_REVIEW';
  note: string | null;
  createdAt: string;
}

export class DepositViewResponseDto {
  depositId: string;
  amountSatang: string;
  amountBase: string;
  status: string;
  createdAt: string;
  confirmedAt: string | null;
  mintedAt: string | null;
  mint: MintViewDto | null;
  reversal: ReversalViewDto | null;
}
