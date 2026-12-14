import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { OtpChallengeAcceptedResponseDto } from './dto/otp-challenge-accepted-response.dto';
import { RequestOtpRequestDto } from './dto/request-otp-request.dto';
import { VerifyOtpRequestDto } from './dto/verify-otp-request.dto';
import { VerifyOtpResultResponseDto } from './dto/verify-otp-result-response.dto';

/**
 * Route names/shapes only, from the FEAT-02 (Customer Register + OTP) dev
 * pack — mocked responses, no application/domain/infrastructure wiring
 * yet. No on-chain call sits directly behind either endpoint (wallet
 * provisioning is queued as an async CUSTOMER_PROVISION operation per the
 * dev pack's own description, not part of this request) so there is no
 * contract discrepancy to flag here the way merchants/listings had.
 *
 * `requestOtp` must answer identically whether or not the phone is
 * already registered (the dev pack is explicit about this — it's the
 * same enumeration concern as auth's unknown-email/wrong-password path,
 * see AuthService.login) — this mock already does, being a fixed shape,
 * but a real implementation must not let that drift.
 *
 * `verifyOtp` issues a real session token on success, unlike
 * `AuthService.login` which only exists for MERCHANT_ADMIN today — the
 * domain already models `SubjectKind` as including `CUSTOMER`
 * (apps/api/src/auth/domain/subject.ts) but there is no admin-account-
 * reader equivalent for customers yet. Kept in its own `customers/`
 * module rather than inside AuthModule even though the path nests under
 * `/auth/otp/...`: customer registration is a different bounded context
 * from merchant-admin session management, same reasoning as keeping
 * `operations`/`purchases` separate from `merchants`/`listings`.
 */
@Controller('api/v1/auth/otp')
export class OtpController {
  @Post('request')
  @HttpCode(202)
  requestOtp(
    @Body() _body: RequestOtpRequestDto,
  ): OtpChallengeAcceptedResponseDto {
    const mock = new OtpChallengeAcceptedResponseDto();
    mock.challengeId = 'ch_8f2a41';
    mock.expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    mock.attemptsAllowed = 5;
    return mock;
  }

  @Post('verify')
  @HttpCode(200)
  verifyOtp(@Body() body: VerifyOtpRequestDto): VerifyOtpResultResponseDto {
    const mock = new VerifyOtpResultResponseDto();
    mock.customerId = 'cus_19bd';
    mock.phone = '+66812345678';
    mock.customerStatus = 'PENDING_WALLET';
    mock.isNewCustomer = true;
    mock.accessToken = `mock.${body.challengeId}.token`;
    mock.expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    mock.operationId = 'op_8f2a41';
    return mock;
  }
}
