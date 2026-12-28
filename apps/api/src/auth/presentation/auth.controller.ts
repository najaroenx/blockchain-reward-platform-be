import { performance } from 'node:perf_hooks';
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Optional,
  Post,
  Req,
  Res,
  UseGuards,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiServiceUnavailableResponse,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { ConfigService } from '@app/config';
import { Request, Response } from 'express';
import {
  AuthService,
  LoginContext,
  REFRESH_TTL_SECONDS,
} from '../application/auth.service';
import {
  AccountLockedException,
  LoginRateLimitedException,
  RefreshTokenInvalidException,
} from '../application/exceptions/auth.exceptions';
import { CurrentAuthContext } from './decorators/current-subject.decorator';
import {
  LoginRequestDto,
  PlatformLoginRequestDto,
} from './dto/login-request.dto';
import {
  LoginErrorResponseDto,
  LoginResponseDto,
  toLoginResponse,
} from './dto/login-response.dto';
import { RegisterRequestDto } from './dto/register-request.dto';
import { RegisterResponseDto } from './dto/register-response.dto';
import {
  RefreshResponseDto,
  toRefreshResponse,
} from './dto/refresh-response.dto';
import {
  SessionsResponseDto,
  toSessionsResponse,
} from './dto/sessions-response.dto';
import { BearerAuthGuard } from './guards/bearer-auth.guard';
import { clientIp, ipHash } from './ip-hash.util';
import { VerifiedToken } from '../application/ports/token-verifier.port';

const REFRESH_COOKIE = 'refresh_token';
export const COOKIE_PATH = '/api/v1/auth';
const REGISTER_WINDOW_MS = 60_000;
const REGISTER_MAX_PEERS = 4_096;

const registerBodyPipe = new ValidationPipe({
  expectedType: RegisterRequestDto,
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
  exceptionFactory: (errors) =>
    new BadRequestException({
      code: 'VALIDATION_FAILED',
      message:
        errors
          .flatMap((error) => Object.values(error.constraints ?? {}))
          .join('; ') || 'Invalid registration request.',
    }),
});

const retryAfterHeader = {
  'Retry-After': {
    description: 'Seconds until the next login attempt can be accepted.',
    schema: { type: 'integer', minimum: 1 },
  },
};

function setRefreshCookie(
  response: Response,
  token: string,
  maxAge?: number,
): void {
  response.cookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: COOKIE_PATH,
    maxAge,
  });
}

@Controller('api/v1/auth')
export class AuthController {
  private readonly registerHits = new Map<string, number[]>();

  constructor(
    private readonly authService: AuthService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  @Post('register')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Register a merchant administrator account' })
  @ApiBody({ type: RegisterRequestDto })
  @ApiCreatedResponse({ type: RegisterResponseDto })
  @ApiBadRequestResponse({
    description: 'VALIDATION_FAILED. Invalid registration request body.',
    type: LoginErrorResponseDto,
  })
  @ApiConflictResponse({
    description: 'EMAIL_TAKEN. The email address is already registered.',
    type: LoginErrorResponseDto,
  })
  @ApiTooManyRequestsResponse({
    description: 'RATE_LIMITED. Too many registration requests from this IP.',
    type: LoginErrorResponseDto,
    headers: retryAfterHeader,
  })
  @ApiServiceUnavailableResponse({
    description: 'AUTH_UNAVAILABLE. Registration is temporarily unavailable.',
    type: LoginErrorResponseDto,
  })
  async register(
    @Body() input: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RegisterResponseDto> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: 'Invalid registration request.',
      });
    }
    const body = (await registerBodyPipe.transform(input, {
      type: 'body',
      metatype: RegisterRequestDto,
    })) as RegisterRequestDto;

    const retryAfterSeconds = this.checkRegisterRateLimit(clientIp(request));
    if (retryAfterSeconds !== null) {
      response.setHeader('Retry-After', retryAfterSeconds);
      throw new LoginRateLimitedException(retryAfterSeconds);
    }

    return this.authService.register(body, { ipHash: ipHash(request) });
  }

  private checkRegisterRateLimit(peer: string): number | null {
    const now = performance.now();
    const cutoff = now - REGISTER_WINDOW_MS;
    const limit = this.config?.merchantSignupIpLimit ?? 30;

    let timestamps = this.registerHits.get(peer);
    if (timestamps) {
      let firstValid = 0;
      while (
        firstValid < timestamps.length &&
        timestamps[firstValid] <= cutoff
      ) {
        firstValid += 1;
      }
      if (firstValid > 0) {
        timestamps = timestamps.slice(firstValid);
      }
    }

    if (!timestamps || timestamps.length === 0) {
      if (
        this.registerHits.size >= REGISTER_MAX_PEERS &&
        !this.registerHits.has(peer)
      ) {
        for (const [key, list] of this.registerHits) {
          if (list.length === 0 || list[list.length - 1] <= cutoff) {
            this.registerHits.delete(key);
          }
        }
        if (this.registerHits.size >= REGISTER_MAX_PEERS) {
          return Math.ceil(REGISTER_WINDOW_MS / 1000);
        }
      }
      timestamps = [];
    }

    if (timestamps.length >= limit) {
      this.registerHits.set(peer, timestamps);
      return Math.max(
        1,
        Math.ceil((timestamps[0] + REGISTER_WINDOW_MS - now) / 1000),
      );
    }

    timestamps.push(now);
    this.registerHits.set(peer, timestamps);
    return null;
  }

  @Post('platform/login')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Log in as a platform administrator with a short-lived access token',
  })
  @ApiOkResponse({ type: LoginResponseDto })
  @ApiUnauthorizedResponse({ type: LoginErrorResponseDto })
  async loginPlatform(
    @Body() body: PlatformLoginRequestDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    try {
      const result = await this.authService.loginPlatform(
        body.username,
        body.password,
        { ipHash: ipHash(request) },
      );
      return toLoginResponse({ ...result, merchantStatus: null });
    } catch (error) {
      if (
        error instanceof AccountLockedException ||
        error instanceof LoginRateLimitedException
      ) {
        response.setHeader('Retry-After', error.retryAfterSeconds);
      }
      throw error;
    }
  }

  @Post('login')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  @ApiOperation({ summary: 'Log in as a merchant administrator' })
  @ApiOkResponse({
    type: LoginResponseDto,
    headers: {
      'Set-Cookie': {
        description: `Refresh token in the ${REFRESH_COOKIE} cookie with HttpOnly, Secure, SameSite=Strict, Path=${COOKIE_PATH}, and Max-Age=${REFRESH_TTL_SECONDS}.`,
        schema: { type: 'string' },
      },
    },
  })
  @ApiBadRequestResponse({
    description: 'Invalid login request body.',
    type: LoginErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'INVALID_CREDENTIALS. The email or password is invalid.',
    type: LoginErrorResponseDto,
  })
  @ApiResponse({
    status: 423,
    description: 'ACCOUNT_LOCKED. The login is temporarily locked.',
    type: LoginErrorResponseDto,
    headers: retryAfterHeader,
  })
  @ApiTooManyRequestsResponse({
    description: 'RATE_LIMITED. The client reached its login request limit.',
    type: LoginErrorResponseDto,
    headers: retryAfterHeader,
  })
  @ApiServiceUnavailableResponse({
    description: 'AUTH_UNAVAILABLE. Access token signing is unavailable.',
    type: LoginErrorResponseDto,
  })
  async login(
    @Body() body: LoginRequestDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LoginResponseDto> {
    const ctx: LoginContext = { ipHash: ipHash(request) };
    try {
      const result = await this.authService.login(
        body.email,
        body.password,
        ctx,
      );
      setRefreshCookie(
        response,
        result.refreshToken,
        REFRESH_TTL_SECONDS * 1000,
      );
      return toLoginResponse(result);
    } catch (error) {
      if (
        error instanceof AccountLockedException ||
        error instanceof LoginRateLimitedException
      ) {
        response.setHeader('Retry-After', error.retryAfterSeconds);
      }
      throw error;
    }
  }

  @Post('refresh')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Pragma', 'no-cache')
  async refresh(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RefreshResponseDto> {
    const refreshToken: string | undefined = request.cookies?.[REFRESH_COOKIE];
    if (refreshToken === undefined) {
      throw new RefreshTokenInvalidException();
    }
    const result = await this.authService.refresh(
      refreshToken,
      ipHash(request),
    );
    setRefreshCookie(response, result.refreshToken, REFRESH_TTL_SECONDS * 1000);
    return toRefreshResponse(result);
  }

  @Post('logout')
  @HttpCode(204)
  @UseGuards(BearerAuthGuard)
  async logout(
    @CurrentAuthContext() auth: VerifiedToken,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.authService.logout(auth.sessionId, ipHash(request));
    response.clearCookie(REFRESH_COOKIE, { path: COOKIE_PATH });
  }

  @Get('sessions')
  @UseGuards(BearerAuthGuard)
  async listSessions(
    @CurrentAuthContext() auth: VerifiedToken,
  ): Promise<SessionsResponseDto> {
    const summaries = await this.authService.listSessions(
      auth.subject.id,
      auth.sessionId,
      auth.subject.kind === 'PLATFORM_ADMIN',
      auth,
    );
    return toSessionsResponse(summaries);
  }

  @Delete('sessions')
  @HttpCode(204)
  @UseGuards(BearerAuthGuard)
  async revokeAllSessions(
    @CurrentAuthContext() auth: VerifiedToken,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.authService.revokeAllFor(
      auth.subject.id,
      'LOGOUT',
      auth.subject.kind === 'PLATFORM_ADMIN',
      {
        initiatingSessionId: auth.sessionId,
        ipHash: ipHash(request),
        callerIdentity: auth,
      },
    );
    response.clearCookie(REFRESH_COOKIE, { path: COOKIE_PATH });
  }
}
