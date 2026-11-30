export interface SessionSummary {
  readonly sessionId: string;
  readonly current: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
}
