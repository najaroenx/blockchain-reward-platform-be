import { IsInt, Max, Min } from 'class-validator';

/**
 * Shape only, from the FEAT-07 dev pack's `IssueRequest` schema — not
 * wired to a real use-case yet (see coupon-types.controller.ts).
 */
export class IssueRequestDto {
  @IsInt()
  @Min(1)
  @Max(10000)
  quantity: number;
}
