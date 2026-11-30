import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

const CHAIN_ID_PATTERN = /^[1-9][0-9]*$/;
const CHAIN_ID_MAX = (1n << 63n) - 1n;

@Injectable()
export class ChainIdPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (
      typeof value !== 'string' ||
      !CHAIN_ID_PATTERN.test(value) ||
      BigInt(value) > CHAIN_ID_MAX
    ) {
      throw new BadRequestException(
        'chain id must be a positive integer up to 2^63-1',
      );
    }
    return value;
  }
}
