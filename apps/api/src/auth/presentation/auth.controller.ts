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
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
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
import {
  COOKIE_PATH,
  REFRESH_COOKIE,
  clearRefreshCookie,
  setRefreshCookie,
} from './refresh-cookie.util';
import { VerifiedToken } from '../application/ports/token-verifier.port';

export {
  COOKIE_PATH,
  REFRESH_COOKIE,
  clearRefreshCookie,
  setRefreshCookie,
} from './refresh-cookie.util';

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

const refreshCookieHeader = {
  'Set-Cookie': {
    description: `Refresh token in the ${REFRESH_COOKIE} cookie with HttpOnly, Secure, SameSite=Strict, Path=${COOKIE_PATH}, and Max-Age=${REFRESH_TTL_SECONDS}.`,
    schema: { type: 'string' },
  },
};

const clearedCookieHeader = {
  'Set-Cookie': {
    description: `Clears the ${REFRESH_COOKIE} cookie at Path=${COOKIE_PATH}.`,
    schema: { type: 'string' },
  },
};

@ApiTags('Auth')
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
  @ApiBadRequestResponse({
    description: 'bad_request. Invalid login request body.',
    type: LoginErrorResponseDto,
  })
  @ApiUnauthorizedResponse({
    description: 'INVALID_CREDENTIALS. The username or password is invalid.',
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
    headers: refreshCookieHeader,
  })
  @ApiBadRequestResponse({
    description: 'bad_request. Invalid login request body.',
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
  @ApiOperation({
    summary: 'Rotate the refresh token and issue a new access token',
    description:
      'Each refresh token works once. Presenting a used token revokes every session in its family.',
  })
  @ApiCookieAuth(REFRESH_COOKIE)
  @ApiOkResponse({ type: RefreshResponseDto, headers: refreshCookieHeader })
  @ApiUnauthorizedResponse({
    description:
      'REFRESH_TOKEN_INVALID, REFRESH_TOKEN_EXPIRED, REFRESH_TOKEN_REVOKED, or SESSION_COMPROMISED when a used token is presented again.',
    type: LoginErrorResponseDto,
  })
  @ApiServiceUnavailableResponse({
    description: 'AUTH_UNAVAILABLE. Access token signing is unavailable.',
    type: LoginErrorResponseDto,
  })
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
  @ApiOperation({ summary: 'Log out the current session' })
  @ApiBearerAuth()
  @ApiNoContentResponse({
    description: 'Logged out. Repeated calls with the same token also succeed.',
    headers: clearedCookieHeader,
  })
  @ApiUnauthorizedResponse({
    description:
      'unauthorized. The bearer token is missing, invalid, or expired.',
    type: LoginErrorResponseDto,
  })
  async logout(
    @CurrentAuthContext() auth: VerifiedToken,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.authService.logout(auth.sessionId, ipHash(request));
    clearRefreshCookie(response);
  }

  @Get('sessions')
  @UseGuards(BearerAuthGuard)
  @ApiOperation({ summary: 'List live sessions for the current account' })
  @ApiBearerAuth()
  @ApiOkResponse({ type: SessionsResponseDto })
  @ApiUnauthorizedResponse({
    description:
      'unauthorized. The bearer token is missing, invalid, or expired. UNAUTHENTICATED. The session is revoked or its owner is disabled.',
    type: LoginErrorResponseDto,
  })
  async listSessions(
    @CurrentAuthContext() auth: VerifiedToken,
  ): Promise<SessionsResponseDto> {
    const summaries = await this.authService.listSessions(
      auth.subject,
      auth.sessionId,
      auth,
    );
    return toSessionsResponse(summaries);
  }

  @Delete('sessions')
  @HttpCode(204)
  @UseGuards(BearerAuthGuard)
  @ApiOperation({ summary: 'Revoke every session for the current account' })
  @ApiBearerAuth()
  @ApiNoContentResponse({
    description: 'Every session for the account is revoked.',
    headers: clearedCookieHeader,
  })
  @ApiUnauthorizedResponse({
    description:
      'unauthorized. The bearer token is missing, invalid, or expired. UNAUTHENTICATED. The session is revoked or its owner is disabled.',
    type: LoginErrorResponseDto,
  })
  async revokeAllSessions(
    @CurrentAuthContext() auth: VerifiedToken,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.authService.revokeAllFor(auth.subject, 'LOGOUT', {
      initiatingSessionId: auth.sessionId,
      ipHash: ipHash(request),
      callerIdentity: auth,
    });
    clearRefreshCookie(response);
  }
}
