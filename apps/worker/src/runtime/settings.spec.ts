import { WorkerSettings } from './settings';

describe('WorkerSettings', () => {
  const database = { DATABASE_URL: 'postgresql://localhost/worker' };

  it('defaults to a 30-second lease and accepts a configured duration', () => {
    expect(WorkerSettings.fromEnvironment(database).leaseMs).toBe(30_000);
    expect(
      WorkerSettings.fromEnvironment({
        ...database,
        WORKER_LEASE_SECONDS: '2',
      }).leaseMs,
    ).toBe(2000);
  });

  it.each(['0', '1.5', 'Infinity'])(
    'rejects invalid lease duration %s',
    (seconds) => {
      expect(() =>
        WorkerSettings.fromEnvironment({
          ...database,
          WORKER_LEASE_SECONDS: seconds,
        }),
      ).toThrow('WORKER_LEASE_SECONDS');
    },
  );
});
