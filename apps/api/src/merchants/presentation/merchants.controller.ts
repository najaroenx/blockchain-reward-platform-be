import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Inject,
  Optional,
  Param,
  Post,
  Req,
  Res,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiBody,
  ApiCreatedResponse,
  ApiHeader,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import {
  InvalidAdminSessionException,
  RoleForbiddenException,
  TokenVerificationErrorException,
} from '../../auth/application/exceptions/auth.exceptions';
import {
  TOKEN_VERIFIER,
  TokenVerifierPort,
  VerifiedToken,
} from '../../auth/application/ports/token-verifier.port';
import { ActorKind } from '../../common/domain/enums';
import { GetMerchantUseCase } from '../application/get-merchant.use-case';
import { OnboardMerchantUseCase } from '../application/onboard-merchant.use-case';
import {
  BindMerchantRequestDto,
  CreateMerchantRequestDto,
} from './dto/create-merchant-request.dto';
import { CreateMerchantResponseDto } from './dto/create-merchant-response.dto';
import { MerchantResponseDto } from './dto/merchant-response.dto';
import { MerchantSignupRateLimit } from './merchant-signup-rate-limit';

const invalidSignupFactory = () =>
  new BadRequestException({
    code: 'VALIDATION_FAILED',
    message: 'Invalid merchant registration.',
  });

const signupBodyPipe = new ValidationPipe({
  expectedType: CreateMerchantRequestDto,
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
  exceptionFactory: invalidSignupFactory,
});

const bindBodyPipe = new ValidationPipe({
  expectedType: BindMerchantRequestDto,
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
  exceptionFactory: invalidSignupFactory,
});

function requirePlainObject(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw invalidSignupFactory();
  }
  return input as Record<string, unknown>;
}

@ApiTags('Merchants')
@Controller('api/v1/merchants')
export class MerchantsController {
  constructor(
    private readonly onboardMerchant: OnboardMerchantUseCase,
    private readonly getMerchant: GetMerchantUseCase,
    private readonly signupRateLimit: MerchantSignupRateLimit,
    @Optional()
    @Inject(TOKEN_VERIFIER)
    private readonly tokenVerifier?: TokenVerifierPort,
  ) {}

  @Post()
  @ApiHeader({
    name: 'Idempotency-Key',
    required: true,
    schema: { type: 'string', minLength: 8, maxLength: 255 },
  })
  @ApiBody({ type: CreateMerchantRequestDto })
  @ApiCreatedResponse({
    type: CreateMerchantResponseDto,
    headers: { Location: { schema: { type: 'string' } } },
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid signup or idempotency key.',
  })
  @ApiResponse({ status: 401, description: 'Invalid or expired bearer token.' })
  @ApiResponse({ status: 403, description: 'Role not allowed.' })
  @ApiResponse({
    status: 409,
    description: 'Email, merchant, or idempotency conflict.',
  })
  @ApiResponse({
    status: 429,
    description: 'Signup rate limit reached.',
    headers: { 'Retry-After': { schema: { type: 'integer' } } },
  })
  @ApiResponse({
    status: 503,
    description: 'Signup or wallet reservation is unavailable.',
  })
  async createMerchant(
    @Body() input: unknown,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Record<string, unknown>> {
    const authHeader = request.headers.authorization;
    const outcome =
      authHeader !== undefined
        ? await this.createForAuthenticatedAdmin(
            authHeader,
            input,
            idempotencyKey,
            request,
            response,
          )
        : await this.createAnonymous(input, idempotencyKey, request, response);

    response.status(outcome.httpStatus);
    if (typeof outcome.body.merchantId === 'string') {
      response.setHeader(
        'Location',
        '/api/v1/merchants/' + encodeURIComponent(outcome.body.merchantId),
      );
    }
    response.setHeader('Cache-Control', 'no-store');
    return outcome.body;
  }

  private async createForAuthenticatedAdmin(
    authHeader: string,
    input: unknown,
    idempotencyKey: string | undefined,
    request: Request,
    response: Response,
  ) {
    const match = /^Bearer\s+([^\s]+)$/i.exec(authHeader.trim());
    if (!match || !this.tokenVerifier) {
      throw new InvalidAdminSessionException();
    }
    let verified: VerifiedToken;
    try {
      verified = await this.tokenVerifier.verify(match[1]);
    } catch (error) {
      if (error instanceof TokenVerificationErrorException) {
        throw new InvalidAdminSessionException();
      }
      throw error;
    }
    if (verified.subject.kind !== ActorKind.MERCHANT_ADMIN) {
      throw new RoleForbiddenException();
    }

    const body = (await bindBodyPipe.transform(requirePlainObject(input), {
      type: 'body',
      metatype: BindMerchantRequestDto,
    })) as BindMerchantRequestDto;

    this.enforceSignupRateLimit(request, response);

    return this.onboardMerchant.bindAuthenticated({
      idempotencyKey,
      name: body.name,
      adminId: verified.subject.id,
      sessionId: verified.sessionId,
    });
  }

  private async createAnonymous(
    input: unknown,
    idempotencyKey: string | undefined,
    request: Request,
    response: Response,
  ) {
    const body = (await signupBodyPipe.transform(requirePlainObject(input), {
      type: 'body',
      metatype: CreateMerchantRequestDto,
    })) as CreateMerchantRequestDto;

    this.enforceSignupRateLimit(request, response);

    return this.onboardMerchant.execute({
      idempotencyKey,
      name: body.name,
      admin: body.admin,
    });
  }

  private enforceSignupRateLimit(request: Request, response: Response): void {
    const delay = this.signupRateLimit.retryAfter(request.ip ?? 'unknown');
    if (delay !== null) {
      response.setHeader('Retry-After', delay);
      throw new HttpException(
        { code: 'RATE_LIMITED', message: 'Too many registration requests.' },
        429,
      );
    }
  }

  @Get(':merchantId')
  @HttpCode(200)
  async getMerchantById(
    @Param('merchantId') merchantId: string,
  ): Promise<MerchantResponseDto> {
    const merchant = await this.getMerchant.execute(merchantId);
    const dto = new MerchantResponseDto();
    dto.merchantId = merchant.merchantId;
    dto.name = merchant.name;
    dto.status = merchant.status as MerchantResponseDto['status'];
    dto.createdAt = merchant.createdAt.toISOString();
    dto.activatedAt = merchant.activatedAt?.toISOString() ?? null;
    dto.wallet = merchant.wallet ?? { address: '', ready: false };
    return dto;
  }
}
