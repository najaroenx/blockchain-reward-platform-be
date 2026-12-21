import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { postgresTransaction } from '../src/infrastructure/postgres-transaction';
import { WorkerSettings } from '../src/runtime/settings';
import { DepositReconciler } from '../src/thb-mint/deposit-reconciler';

const url = process.env.TEST_POSTGRES_URL;
const postgresSuite = url ? describe : describe.skip;

postgresSuite('Manual deposit handoff', () => {
  const merchantId = 'mch_' + randomUUID();
  const operator = 'plat_' + randomUUID();
  const ids: string[] = [];
  const workers: DepositReconciler[] = [];
  let pool: Pool;

  function processor() {
    const worker = new DepositReconciler(
      WorkerSettings.fromEnvironment({ DATABASE_URL: url }),
    );
    workers.push(worker);
    return worker;
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    await pool.query(
      "INSERT INTO merchant(id,name,status,activated_at) VALUES ($1,'test','ACTIVE',now())",
      [merchantId],
    );
    await pool.query(
      "INSERT INTO platform_admin(id,username,password_hash) VALUES ($1,$1,'$argon2id$test')",
      [operator],
    );
  });

  afterAll(async () => {
    await Promise.all(
      workers.map((worker) => worker.beforeApplicationShutdown()),
    );
    try {
      await pool.query('DELETE FROM thb_mint WHERE deposit_id=ANY($1)', [ids]);
      await pool.query(
        "DELETE FROM operation WHERE kind='THB_MINT' AND subject_id=ANY($1)",
        [ids],
      );
      await pool.query('DELETE FROM idempotency_key WHERE deposit_id=ANY($1)', [
        ids,
      ]);
      await pool.query('DELETE FROM thb_deposit WHERE id=ANY($1)', [ids]);
      await pool.query('DELETE FROM psp_webhook WHERE id=ANY($1)', [ids]);
      await pool.query('DELETE FROM platform_admin WHERE id=$1', [operator]);
      await pool.query('DELETE FROM merchant WHERE id=$1', [merchantId]);
    } finally {
      await pool.end();
    }
  });

  async function confirm(
    overrides: Record<string, string> = {},
    copies = 1,
    actor = operator,
  ) {
    const depositId = 'dep_' + randomUUID();
    ids.push(depositId);
    const amountSatang = '10050';
    const amountBase = '100500000000000000000';
    const confirmedAt = new Date().toISOString();
    const receipt = {
      depositId,
      merchantId,
      amountSatang,
      amountBase,
      confirmedAt,
      status: 'CONFIRMED',
      ...overrides,
    };
    const fingerprint =
      '0x' +
      createHash('sha256')
        .update(JSON.stringify({ amountSatang, merchantId }))
        .digest('hex');
    await postgresTransaction(pool, async (db) => {
      await db.query(
        `INSERT INTO thb_deposit(id,holder_kind,holder_id,provider,provider_ref,amount_satang,amount_base,status,confirmed_by,confirmed_at)
        VALUES ($1,'MERCHANT',$2,'manual',$1,$3,$4,'CONFIRMED',$5,$6)`,
        [
          depositId,
          merchantId,
          amountSatang,
          amountBase,
          operator,
          confirmedAt,
        ],
      );
      for (let i = 0; i < copies; i++) {
        await db.query(
          `INSERT INTO idempotency_key(id,scope,key,fingerprint,expires_at,deposit_id,response_status,response_body)
          VALUES ($1,$2,$1,$3,now()+interval '72 hours',$4,201,$5)`,
          [
            randomUUID(),
            `platform:${actor}:POST:/v1/deposits`,
            fingerprint,
            depositId,
            receipt,
          ],
        );
      }
    });
    return depositId;
  }

  it('quarantines invalid receipts and legacy confirmations before queue creation', async () => {
    const expected = new Map([
      [await confirm({}, 1, 'different'), 'OPERATOR_MISMATCH'],
      [await confirm({}, 0), 'MISSING_RECEIPT'],
      [await confirm({}, 2), 'REUSED_RECEIPT'],
      [await confirm({ merchantId: 'wrong' }), 'MERCHANT_MISMATCH'],
      [await confirm({ amountSatang: '1' }), 'AMOUNT_MISMATCH'],
      [await confirm({ confirmedAt: 'yesterday' }), 'TIME_MISMATCH'],
      [await confirm({ depositId: ids[0] }), 'REFERENCE_MISMATCH'],
    ]);
    for (const provider of ['mock', 'psp']) {
      const id = 'dep_' + randomUUID();
      ids.push(id);
      await pool.query(
        `INSERT INTO psp_webhook(id,provider,provider_event_id,event_type,raw_body,signature,signature_ok)
        VALUES ($1,$2,$1,'charge.complete','{}','test',true)`,
        [id, provider],
      );
      await pool.query(
        `INSERT INTO thb_deposit(id,holder_kind,holder_id,provider,provider_ref,amount_satang,amount_base,expires_at)
        VALUES ($1,'MERCHANT',$2,$3,$1,10050,'100500000000000000000',now()+interval '1 day')`,
        [id, merchantId, provider],
      );
      await pool.query(
        "UPDATE thb_deposit SET status='CONFIRMED',webhook_id=$1,confirmed_at=now() WHERE id=$1",
        [id],
      );
      expected.set(id, provider === 'mock' ? 'MOCK_SOURCE' : 'LEGACY_PSP');
    }
    await processor().enqueuePending();
    const rows = await pool.query(
      `SELECT v.deposit_id,v.rejection,o.id FROM deposit_verification v
      LEFT JOIN operation o ON o.subject_id=v.deposit_id WHERE v.deposit_id=ANY($1)`,
      [[...expected.keys()]],
    );
    expect(rows.rows).toHaveLength(expected.size);
    for (const row of rows.rows)
      expect(row).toEqual({
        deposit_id: row.deposit_id,
        rejection: expected.get(row.deposit_id),
        id: null,
      });
  });

  it('recovers a locked deposit on the next worker startup', async () => {
    const id = await confirm();
    const startAndStop = async () => {
      const worker = new DepositReconciler(
        WorkerSettings.fromEnvironment({ DATABASE_URL: url }),
      );
      worker.onApplicationBootstrap();
      await worker.beforeApplicationShutdown();
    };
    const jobs = async () =>
      (
        await pool.query(
          "SELECT id FROM operation WHERE subject_id=$1 AND kind='THB_MINT'",
          [id],
        )
      ).rows;
    await postgresTransaction(pool, async (db) => {
      await db.query('SELECT id FROM thb_deposit WHERE id=$1 FOR UPDATE', [id]);
      await startAndStop();
      expect(await jobs()).toHaveLength(0);
    });
    await startAndStop();
    await startAndStop();
    expect(await jobs()).toHaveLength(1);
  });

  it('recovers committed confirmations after receipt expiry and queues once across restarts', async () => {
    const id = await confirm();
    await pool.query('DELETE FROM idempotency_key WHERE deposit_id=$1', [id]);
    await Promise.all([
      processor().enqueuePending(),
      processor().enqueuePending(),
    ]);
    await processor().enqueuePending();
    const jobs = await pool.query(
      `SELECT o.kind,s.name,b.topic,b.payload FROM operation o
      JOIN operation_step s ON s.operation_id=o.id JOIN outbox b ON b.operation_id=o.id WHERE o.subject_id=$1`,
      [id],
    );
    expect(jobs.rows).toEqual([
      {
        kind: 'THB_MINT',
        name: 'mint',
        topic: 'thb.mint.v1',
        payload: { depositId: id },
      },
    ]);
  });
});
