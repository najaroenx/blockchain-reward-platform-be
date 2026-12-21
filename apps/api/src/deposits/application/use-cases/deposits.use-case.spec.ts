import { DepositsUseCase } from './deposits.use-case';
import {
  bahtToSatangSchema,
  satangToBaht,
  satangToBase,
} from '../../domain/deposit';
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
  it.each([
    ['0.01', '1', '0.01'],
    ['100', '10000', '100.00'],
    ['100.5', '10050', '100.50'],
    ['100.50', '10050', '100.50'],
    ['92233720368547758.07', '9223372036854775807', '92233720368547758.07'],
  ])('converts %s THB exactly', (amount, satang, formatted) => {
    expect(bahtToSatangSchema.parse(amount)).toBe(satang);
    expect(satangToBaht(satang)).toBe(formatted);
  });
  it.each([
    '00',
    '0',
    '0.00',
    '-1',
    '01.00',
    '1.234',
    '1.',
    '1e9',
    '92233720368547758.08',
  ])('rejects %s', (amount) => {
    expect(bahtToSatangSchema.safeParse(amount).success).toBe(false);
  });
});
