import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  Injectable,
  Param,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiResponse,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import {
  InvalidAdminSessionException,
  RoleForbiddenException,
} from '../../auth/application/exceptions/auth.exceptions';
import { VerifiedToken } from '../../auth/application/ports/token-verifier.port';
import { CurrentAuthContext } from '../../auth/presentation/decorators/current-subject.decorator';
import { BearerAuthGuard } from '../../auth/presentation/guards/bearer-auth.guard';
import { clientIp } from '../../auth/presentation/ip-hash.util';
import { ActorKind } from '../../common/domain/enums';
import { IdempotencyInProgressException } from '../../idempotency/idempotency.exceptions';
import { InvalidMerchantSignupException } from '../application/exceptions/merchant.exceptions';
import { GetMerchantUseCase } from '../application/get-merchant.use-case';
import {
  OnboardMerchantUseCase,
  validateMerchantIdempotencyKey,
} from '../application/onboard-merchant.use-case';
import { CreateMerchantRequestDto } from './dto/create-merchant-request.dto';
import { CreateMerchantResponseDto } from './dto/create-merchant-response.dto';
import { MerchantResponseDto } from './dto/merchant-response.dto';
import { MerchantSignupRateLimit } from './merchant-signup-rate-limit';

@Injectable()
export class MerchantBearerAuthGuard implements CanActivate {
  constructor(private readonly bearerAuth: BearerAuthGuard) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    try {
      return await this.bearerAuth.canActivate(context);
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        throw new InvalidAdminSessionException();
      }
      throw error;
    }
  }
}

const createMerchantBodyPipe = new ValidationPipe({
  expectedType: CreateMerchantRequestDto,
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
  exceptionFactory: () => new InvalidMerchantSignupException(),
});

function requirePlainObject(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidMerchantSignupException();
  }
  return input as Record<string, unknown>;
}

@ApiTags('Merchants')
@ApiBearerAuth()
@UseGuards(MerchantBearerAuthGuard)
@Controller(['v1/merchants', 'api/v1/merchants'])
export class MerchantsController {
  constructor(
    private readonly onboardMerchant: OnboardMerchantUseCase,
    private readonly getMerchant: GetMerchantUseCase,
    private readonly signupRateLimit: MerchantSignupRateLimit,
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
    description: 'IDEMPOTENCY_KEY_REQUIRED or VALIDATION_FAILED.',
  })
  @ApiUnauthorizedResponse({
    description: 'UNAUTHENTICATED. Valid live bearer session is required.',
  })
  @ApiForbiddenResponse({
    description: 'FORBIDDEN or ACCOUNT_DISABLED.',
  })
  @ApiResponse({
    status: 409,
    description:
      'ADMIN_ALREADY_HAS_MERCHANT, IDEMPOTENCY_KEY_REUSED, or IDEMPOTENCY_KEY_IN_PROGRESS.',
    headers: { 'Retry-After': { schema: { type: 'integer' } } },
  })
  @ApiResponse({
    status: 429,
    description: 'RATE_LIMITED.',
    headers: { 'Retry-After': { schema: { type: 'integer' } } },
  })
  @ApiResponse({
    status: 503,
    description: 'SIGNUP_UNAVAILABLE or WALLET_UNAVAILABLE.',
  })
  async createMerchant(
    @CurrentAuthContext() auth: VerifiedToken,
    @Body() input: unknown,
    @Headers('idempotency-key')
    idempotencyKey: string | string[] | undefined,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Record<string, unknown>> {
    if (auth.subject.kind !== ActorKind.MERCHANT_ADMIN) {
      throw new RoleForbiddenException();
    }
    const key = validateMerchantIdempotencyKey(idempotencyKey);
    const body = (await createMerchantBodyPipe.transform(
      requirePlainObject(input),
      {
        type: 'body',
        metatype: CreateMerchantRequestDto,
      },
    )) as CreateMerchantRequestDto;

    this.enforceSignupRateLimit(request, response);

    let outcome;
    try {
      outcome = await this.onboardMerchant.execute({
        idempotencyKey: key,
        name: body.name,
        adminId: auth.subject.id,
        sessionId: auth.sessionId,
      });
    } catch (error) {
      if (error instanceof IdempotencyInProgressException) {
        response.setHeader('Retry-After', 1);
      }
      throw error;
    }

    response.status(outcome.httpStatus);
    if (typeof outcome.body.merchantId === 'string') {
      const basePath = request.path.startsWith('/api/')
        ? '/api/v1/merchants'
        : '/v1/merchants';
      response.setHeader(
        'Location',
        `${basePath}/${encodeURIComponent(outcome.body.merchantId)}`,
      );
    }
    response.setHeader('Cache-Control', 'no-store');
    return outcome.body;
  }

  private enforceSignupRateLimit(request: Request, response: Response): void {
    const delay = this.signupRateLimit.retryAfter(clientIp(request));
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
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: MerchantResponseDto })
  @ApiUnauthorizedResponse({
    description: 'UNAUTHENTICATED. Valid live bearer session is required.',
  })
  @ApiForbiddenResponse({
    description: 'FORBIDDEN. Caller cannot access this merchant.',
  })
  @ApiNotFoundResponse({
    description: 'MERCHANT_NOT_FOUND.',
  })
  async getMerchantById(
    @CurrentAuthContext() auth: VerifiedToken,
    @Param('merchantId') merchantId: string,
  ): Promise<MerchantResponseDto> {
    const merchant = await this.getMerchant.execute(merchantId, auth);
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
