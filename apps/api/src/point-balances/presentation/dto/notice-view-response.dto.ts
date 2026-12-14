/** Shape only, from the FEAT-06 dev pack's `NoticeView` schema. */
export class NoticeViewResponseDto {
  noticeId: string;
  bucketId: string;
  thresholdDays: number;
  channel: string;
  notifiedAt: string;
}
