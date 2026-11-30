import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Delete,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { AuthService, LoginContext } from '../application/auth.service';
import { RefreshTokenInvalidException } from '../application/exceptions/auth.exceptions';
import { CurrentAuthContext } from './decorators/current-subject.decorator';
import { LoginRequestDto } from './dto/login-request.dto';
import { toLoginResponse, LoginResponseDto } from './dto/login-response.dto';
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

function setRefreshCookie(response: Response, token: string): void {
  response.cookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: COOKIE_PATH,
  });
}

@Controller('api/v1/auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Post('login')
  async login(
    @Body() body: LoginRequestDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LoginResponseDto> {
    const ctx: LoginContext = { ipHash: ipHash(request) };
    const result = await this.authService.login(body.email, body.password, ctx);
    setRefreshCookie(response, result.refreshToken);
    return toLoginResponse(result);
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
    );
    return toSessionsResponse(summaries);
  }

  @Delete('sessions')
  @HttpCode(204)
  @UseGuards(BearerAuthGuard)
  async revokeAllSessions(
    @CurrentAuthContext() auth: VerifiedToken,
  ): Promise<void> {
    await this.authService.revokeAllFor(auth.subject.id);
  }
}
