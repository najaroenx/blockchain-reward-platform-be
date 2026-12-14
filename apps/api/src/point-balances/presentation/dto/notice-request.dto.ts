import { IsIn, IsString, MaxLength } from 'class-validator';

/**
 * Shape only, from the FEAT-06 dev pack's `NoticeRequest` schema — not
 * wired to a real use-case yet (see point-balances.controller.ts).
 */
export class NoticeRequestDto {
  @IsString()
  @MaxLength(64)
  bucketId: string;

  @IsIn([30, 7, 1])
  thresholdDays: 30 | 7 | 1;

  @IsIn(['PUSH', 'EMAIL', 'SMS'])
  channel: 'PUSH' | 'EMAIL' | 'SMS';
}
