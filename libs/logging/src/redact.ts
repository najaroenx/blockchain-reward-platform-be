export const MASK = '[redacted]';

export const SECRET_KEYS = [
  'password',
  'privatekey',
  'secret',
  'token',
  'authorization',
  'cookie',
  'idempotencykey',
  'keyref',
  'keyarn',
  'mnemonic',
  'seed',
  'code',
  'databaseurl',
  'rpcurl',
] as const;

function isSecretKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_-]/g, '');
  return SECRET_KEYS.some((secret) => normalized.includes(secret));
}

export function redact(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (depth > 12) {
    return '[depth-limit]';
  }
  if (value instanceof Error) {
    return { errorType: value.constructor.name };
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      return '[circular]';
    }
    seen.add(value);
    return value.map((item) => redact(item, depth + 1, seen));
  }
  if (value !== null && typeof value === 'object') {
    if (seen.has(value)) {
      return '[circular]';
    }
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = isSecretKey(key) ? MASK : redact(item, depth + 1, seen);
    }
    return out;
  }
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null ||
    value === undefined
  ) {
    return value;
  }
  return `[${typeof value}]`;
}
