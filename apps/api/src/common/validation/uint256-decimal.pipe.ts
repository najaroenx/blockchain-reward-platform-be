import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

const UINT256_PATTERN = /^(0|[1-9][0-9]{0,77})$/;
const UINT256_MAX = (1n << 256n) - 1n;

@Injectable()
export class Uint256Pipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (
      typeof value !== 'string' ||
      !UINT256_PATTERN.test(value) ||
      BigInt(value) > UINT256_MAX
    ) {
      throw new BadRequestException(
        'must be a canonical uint256 decimal string',
      );
    }
    return value;
  }
}
