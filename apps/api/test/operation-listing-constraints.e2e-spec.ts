import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';

/**
 * Proves the FEAT-08/FEAT-09 `operation` table guarantee that at most one
 * unfinished listing-related operation exists per listing at a time —
 * mirrors legacy-python/tests/integration/test_listing_constraints.py's T19
 * cases (uq_listing_inflight, migration 1732600000011, joined by LISTING_BUY
 * in 1732600000012).
 *
 * The Python T19 tests run against SQLite, where the docstring notes only
 * `uq_listing_inflight` exists — every other trigger there is Postgres-only.
 * This file runs against the real migrated Postgres, where two more
 * Postgres-only triggers are in play and change what a bare INSERT can do:
 *   - `trg_operation_status_transition` (1732600000016) requires every new
 *     operation to start PENDING; FINALIZED/CHAIN_REVERTED must be reached
 *     through the real UPDATE lifecycle (PENDING→SUBMITTED→CONFIRMED→
 *     FINALIZED, or PENDING→SUBMITTED→CHAIN_REVERTED), not inserted directly.
 *   - `trg_delist_admissible` (1732600000012) and `trg_buy_admissible`
 *     (1732600000013) both require their operation's subject_id to be a
 *     real, ACTIVE `listing` row — which itself requires a full
 *     marketplace write-side fixture (merchant → coupon_type → wallet →
 *     coupon_code → listing_item × quantity → listing_chain, several of
 *     them DEFERRABLE constraint triggers checked at commit). That whole
 *     vertical is still an empty skeleton per the approved plan — building
 *     it here to satisfy a test would mean guessing at unverified business
 *     rules, which AGENTS.md's issue-validation rule is there to prevent.
 *     So only LISTING_CREATE is exercised below: it is the one kind
 *     `uq_listing_inflight` covers that carries no admissibility trigger,
 *     and still proves the shared index. LISTING_BUY/LISTING_DELETE cases
 *     belong with the coupons vertical once it exists.
 *
 * `operation` has no TypeORM entity and no apps/api feature yet, so this
 * exercises the migrated schema directly with raw SQL.
 */
describe('operation table listing constraints (e2e, raw SQL)', () => {
  let dataSource: DataSource;
  const operationIds: string[] = [];

  function id(prefix: string): string {
    return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }

  async function insertPending(values: {
    id: string;
    kind: string;
    subjectId: string;
  }): Promise<void> {
    await dataSource.query(
      `INSERT INTO operation (id, actor_scope, kind, status, subject_id, payload)
       VALUES ($1, 'merchant:mch_1', $2, 'PENDING', $3, '{}')`,
      [values.id, values.kind, values.subjectId],
    );
    operationIds.push(values.id);
  }

  async function advance(operationId: string, status: string): Promise<void> {
    await dataSource.query('UPDATE operation SET status = $1 WHERE id = $2', [
      status,
      operationId,
    ]);
  }

  async function finalize(operationId: string): Promise<void> {
    await advance(operationId, 'SUBMITTED');
    await advance(operationId, 'CONFIRMED');
    await advance(operationId, 'FINALIZED');
  }

  async function revert(operationId: string): Promise<void> {
    await advance(operationId, 'SUBMITTED');
    await advance(operationId, 'CHAIN_REVERTED');
  }

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      url: process.env.DATABASE_URL,
    });
    await dataSource.initialize();
  });

  afterAll(async () => {
    await dataSource.query(`DELETE FROM operation WHERE id = ANY($1::text[])`, [
      operationIds,
    ]);
    await dataSource.destroy();
  });

  it('T19: a second unfinished LISTING_CREATE on the same listing is rejected', async () => {
    const subjectId = id('lst');
    await insertPending({ id: id('op'), kind: 'LISTING_CREATE', subjectId });

    await expect(
      insertPending({ id: id('op'), kind: 'LISTING_CREATE', subjectId }),
    ).rejects.toThrow(/uq_listing_inflight/);
  });

  it('T19: a FINALIZED operation frees the listing for a new one', async () => {
    const subjectId = id('lst');
    const first = id('op');
    await insertPending({ id: first, kind: 'LISTING_CREATE', subjectId });
    await finalize(first);

    await expect(
      insertPending({ id: id('op'), kind: 'LISTING_CREATE', subjectId }),
    ).resolves.not.toThrow();
  });

  it('T19: a CHAIN_REVERTED operation frees the listing for a new one', async () => {
    const subjectId = id('lst');
    const first = id('op');
    await insertPending({ id: first, kind: 'LISTING_CREATE', subjectId });
    await revert(first);

    await expect(
      insertPending({ id: id('op'), kind: 'LISTING_CREATE', subjectId }),
    ).resolves.not.toThrow();
  });
});
