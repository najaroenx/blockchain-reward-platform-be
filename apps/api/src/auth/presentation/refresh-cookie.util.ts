import { Response } from 'express';

export const REFRESH_COOKIE = 'refresh_token';
export const COOKIE_PATH = '/api/v1/auth';

export function setRefreshCookie(
  response: Response,
  token: string,
  maxAgeMs?: number,
): void {
  response.cookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: COOKIE_PATH,
    maxAge: maxAgeMs,
  });
}

export function clearRefreshCookie(response: Response): void {
  response.clearCookie(REFRESH_COOKIE, { path: COOKIE_PATH });
}
