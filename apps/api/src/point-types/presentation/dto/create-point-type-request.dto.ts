import {
  IsInt,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/**
 * Shape only, from the FEAT-04 (Create Point Type) dev pack's
 * `CreatePointTypeRequest` schema — not wired to a real use-case yet (see
 * point-types.controller.ts).
 */
export class CreatePointTypeRequestDto {
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  name: string;

  @Matches(/^[A-Z][A-Z0-9]{1,10}$/)
  symbol: string;

  @IsInt()
  @Min(0)
  @Max(30)
  decimals: number;
}
