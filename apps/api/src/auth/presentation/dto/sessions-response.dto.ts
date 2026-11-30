import { SessionSummary } from '../../application/dto/session-summary.dto';

export class SessionViewDto {
  sessionId: string;
  current: boolean;
  createdAt: string;
  expiresAt: string;
}

export class SessionsResponseDto {
  sessions: SessionViewDto[];
}

export function toSessionsResponse(
  summaries: readonly SessionSummary[],
): SessionsResponseDto {
  const dto = new SessionsResponseDto();
  dto.sessions = summaries.map((s) => ({
    sessionId: s.sessionId,
    current: s.current,
    createdAt: s.createdAt,
    expiresAt: s.expiresAt,
  }));
  return dto;
}
