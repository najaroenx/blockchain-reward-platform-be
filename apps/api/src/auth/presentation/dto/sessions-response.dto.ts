import { ApiProperty } from '@nestjs/swagger';
import { SessionSummary } from '../../application/dto/session-summary.dto';

export class SessionViewDto {
  @ApiProperty({ example: 'ses_8f2a419bc012' })
  sessionId: string;

  @ApiProperty({ description: 'True for the session making this request.' })
  current: boolean;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ format: 'date-time' })
  expiresAt: string;
}

export class SessionsResponseDto {
  @ApiProperty({ type: [SessionViewDto] })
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
