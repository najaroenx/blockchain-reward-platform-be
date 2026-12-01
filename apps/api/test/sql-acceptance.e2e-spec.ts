import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Runs legacy-python's own tests/sql/*_acceptance.sql files — hand-written raw-SQL
 * acceptance tests for every FEAT-01..14 schema/trigger guarantee, ported 1:1 from
 * legacy-python/tests/sql into ./sql here. Each file runs inside its own
 * BEGIN…ROLLBACK (no side effects on the real DB) and records a PASS/FAIL/ERROR
 * (and sometimes APP/DEFER) verdict per numbered case.
 *
 * Two deliberate deviations from the legacy-python originals:
 *   - the one display line reading `alembic_version` is swapped for this project's
 *     `typeorm_migrations` table (TypeORM's migration tracking table, not Alembic's).
 *   - feat05's T2-T6 lot fixture is re-anchored to `now()` instead of a fixed past
 *     `pg_temp.t0()`: `trg_point_reservation_balance` (T3-T6) checks availability
 *     against the real clock inside the trigger itself, which a test cannot pin, so
 *     a fixed-calendar-date fixture silently drifts stale as real time passes it —
 *     confirmed by diffing the ported trigger function byte-for-byte against
 *     legacy-python's migration 0008 (identical) before concluding the fixture, not
 *     the port, was wrong.
 *
 * FAIL/ERROR means the database failed to enforce something it should. Verdicts of
 * APP (enforced by legacy-python's application code, not the database) or DEFER (an
 * undecided design question even upstream) are not failures here.
 */
describe('SQL acceptance suite (FEAT-01..14, e2e, raw SQL)', () => {
  const sqlDir = join(__dirname, 'sql');
  const files = readdirSync(sqlDir)
    .filter((name) => name.endsWith('_acceptance.sql'))
    .sort();

  function runAcceptanceFile(file: string): string {
    try {
      return execFileSync('psql', [
        process.env.DATABASE_URL as string,
        '-f',
        join(sqlDir, file),
      ]).toString('utf8');
    } catch (error) {
      const e = error as { stdout?: Buffer; stderr?: Buffer; message: string };
      throw new Error(
        `psql exited non-zero running ${file}\n--- stdout ---\n${
          e.stdout?.toString('utf8') ?? ''
        }\n--- stderr ---\n${e.stderr?.toString('utf8') ?? e.message}`,
      );
    }
  }

  it('found all 14 acceptance files', () => {
    expect(files).toHaveLength(14);
  });

  it.each(files)(
    '%s has no FAIL/ERROR verdicts',
    (file) => {
      const output = runAcceptanceFile(file);

      const badLines = output
        .split('\n')
        .filter((line) => /\|\s*(FAIL|ERROR)\s*\|/.test(line));

      expect(badLines).toEqual([]);
    },
    30_000,
  );
});
