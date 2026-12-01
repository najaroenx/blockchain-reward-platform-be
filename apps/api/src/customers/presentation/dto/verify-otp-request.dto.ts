import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

/**
 * Shape only, from the FEAT-02 dev pack's `VerifyOtpRequest` schema — no
 * phone field on purpose (F7): the phone comes from the challenge the
 * server already created, never from the request body.
 */
export class VerifyOtpRequestDto {
  @IsString()
  @MaxLength(64)
  challengeId: string;

  @Matches(/^[0-9]{6}$/)
  code: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  displayName?: string;
}
