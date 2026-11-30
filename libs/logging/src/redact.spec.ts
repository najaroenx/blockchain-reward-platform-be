import { MASK, redact } from './redact';

describe('redact', () => {
  it('masks password and other secret-shaped keys regardless of case/separators', () => {
    const result = redact({
      email: 'owner@shop.co.th',
      password: 'correct-horse-battery-staple',
      Authorization: 'Bearer abc.def.ghi',
      refresh_token: 'abc123',
      api_key_ref: 'kms:key/abc',
    }) as Record<string, unknown>;

    expect(result.email).toBe('owner@shop.co.th');
    expect(result.password).toBe(MASK);
    expect(result.Authorization).toBe(MASK);
    expect(result.refresh_token).toBe(MASK);
    expect(result.api_key_ref).toBe(MASK);
  });

  it('masks secrets nested inside objects and arrays', () => {
    const result = redact({
      request: { body: { email: 'a@b.co', password: 'secret' } },
      attempts: [{ password: 'one' }, { password: 'two' }],
    }) as any;

    expect(result.request.body.password).toBe(MASK);
    expect(result.request.body.email).toBe('a@b.co');
    expect(result.attempts[0].password).toBe(MASK);
    expect(result.attempts[1].password).toBe(MASK);
  });

  it('reduces an Error to just its constructor name, never its message or stack', () => {
    const result = redact({
      error: new TypeError('contains a secret token value'),
    }) as any;
    expect(result.error).toEqual({ errorType: 'TypeError' });
  });

  it('replaces circular references instead of looping forever', () => {
    const value: Record<string, unknown> = { password: 'x' };
    value.self = value;

    const result = redact(value) as any;

    expect(result.password).toBe(MASK);
    expect(result.self).toBe('[circular]');
  });

  it('stops descending past the depth limit', () => {
    let value: Record<string, unknown> = { password: 'leaf' };
    for (let i = 0; i < 20; i += 1) {
      value = { nested: value };
    }

    const result = JSON.stringify(redact(value));

    expect(result).toContain('[depth-limit]');
    expect(result).not.toContain('leaf');
  });
});
