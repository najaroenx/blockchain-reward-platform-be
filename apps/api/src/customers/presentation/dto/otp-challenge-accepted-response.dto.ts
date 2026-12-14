/** Shape only, from the FEAT-02 dev pack's `OtpChallengeAccepted` schema. */
export class OtpChallengeAcceptedResponseDto {
  challengeId: string;
  expiresAt: string;
  attemptsAllowed: number;
}
