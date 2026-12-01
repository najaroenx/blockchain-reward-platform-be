import { IsString, MaxLength } from 'class-validator';

/**
 * Shape only, from the FEAT-02 (Customer Register + OTP) dev pack's
 * `RequestOtpRequest` schema — not wired to a real use-case yet (see
 * otp.controller.ts). Real normalization (0812345678 / +66812345678 /
 * 66812345678 / 081-234-5678 → the same E.164 value) belongs in the
 * application layer once this is implemented for real, not here.
 */
export class RequestOtpRequestDto {
  @IsString()
  @MaxLength(32)
  phone: string;
}
