import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

@Injectable()
export class EthAddressPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (typeof value !== 'string' || !ADDRESS_PATTERN.test(value)) {
      throw new BadRequestException('must be a 20-byte hexadecimal address');
    }
    return value.toLowerCase();
  }
}
