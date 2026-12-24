import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Delete,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiOkResponse,
  ApiOperation,
  ApiResponse,
  ApiServiceUnavailableResponse,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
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
import {
  RefreshResponseDto,
  toRefreshResponse,
} from './dto/refresh-response.dto';
import {
  SessionsResponseDto,
  toSessionsResponse,
} from './dto/sessions-response.dto';
import { BearerAuthGuard } from './guards/bearer-auth.guard';
import { ipHash } from './ip-hash.util';
import { VerifiedToken } from '../application/ports/token-verifier.port';

const REFRESH_COOKIE = 'refresh_token';
export const COOKIE_PATH = '/api/v1/auth';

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
  constructor(private readonly authService: AuthService) {}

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
    setRefreshCookie(response, result.refreshToken);
    return toRefreshResponse(result);
  }

  @Post('logout')
  @HttpCode(204)
  @UseGuards(BearerAuthGuard)
  async logout(
    @CurrentAuthContext() auth: VerifiedToken,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.authService.logout(auth.sessionId);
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
    );
    return toSessionsResponse(summaries);
  }

  @Delete('sessions')
  @HttpCode(204)
  @UseGuards(BearerAuthGuard)
  async revokeAllSessions(
    @CurrentAuthContext() auth: VerifiedToken,
  ): Promise<void> {
    await this.authService.revokeAllFor(
      auth.subject.id,
      'ADMIN_REVOKED',
      auth.subject.kind === 'PLATFORM_ADMIN',
    );
  }
}
