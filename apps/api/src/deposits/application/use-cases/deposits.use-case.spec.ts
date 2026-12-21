import { DepositsUseCase } from './deposits.use-case';
import { amountSatangSchema, satangToBase } from '../../domain/deposit';
import { VerifiedToken } from '../../../auth/application/ports/token-verifier.port';

describe('manual deposit', () => {
  const repo = { create: jest.fn(), find: jest.fn() };
  const deposits = new DepositsUseCase(repo);
  const identity: VerifiedToken = {
    subject: { id: 'plat_test', kind: 'PLATFORM_ADMIN', merchantId: null },
    sessionId: 'session',
  };
  const input = { merchantId: 'mch_a', amountSatang: '10050' };
  it('scopes by actor and includes the recipient in the fingerprint', () => {
    deposits.create(identity, 'same-key', input);
    deposits.create(identity, 'same-key', { ...input, merchantId: 'mch_b' });
    const [a, b] = repo.create.mock.calls.map(([request]) => request);
    expect(a.scope).toBe(b.scope);
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });
  it.each(['1', '99', '100', '2000', '10050', '5000000', '123456789'])(
    'converts %s without rounding',
    (amount) => {
      expect(satangToBase(amount)).toBe(amount + '0'.repeat(16));
    },
  );
  it.each(['00', '1.00', '1e9', '9223372036854775808'])(
    'rejects %s',
    (amount) => {
      expect(amountSatangSchema.safeParse(amount).success).toBe(false);
    },
  );
});
