import { Injectable } from '@nestjs/common';
import { ConfigService } from '@app/config';
import { performance } from 'node:perf_hooks';

const minuteMs = 60_000;
const maxPeers = 4096;

@Injectable()
export class MerchantSignupRateLimit {
  private window = -1;
  private readonly counts = new Map<string, number>();

  constructor(private readonly config: ConfigService) {}

  retryAfter(peer: string): number | null {
    const now = performance.now();
    const window = Math.floor(now / minuteMs);
    if (window !== this.window) {
      this.counts.clear();
      this.window = window;
    }

    const count = this.counts.get(peer) ?? 0;
    if (
      count >= this.config.merchantSignupIpLimit ||
      (count === 0 && this.counts.size >= maxPeers)
    ) {
      return Math.ceil(((window + 1) * minuteMs - now) / 1000);
    }

    this.counts.set(peer, count + 1);
    return null;
  }
}
