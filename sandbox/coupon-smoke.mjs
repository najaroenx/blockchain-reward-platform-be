import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';
import { Contract, JsonRpcProvider } from 'ethers';
import pg from 'pg';

const require = createRequire(import.meta.url);
const couponAbi = require('../libs/contracts/src/abi/Coupon.json');
const marketplaceAbi = require('../libs/contracts/src/abi/Marketplace.json');

const { API_URL, DATABASE_URL, RPC_URL } = process.env;
const deployment = JSON.parse(readFileSync('/data/deployment.json', 'utf8'));

async function post(path, body, status, headers = {}) {
  const response = await fetch(new URL(path, API_URL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  if (response.status !== status) {
    throw new Error(
      `${path} returned ${response.status} ${await response.text()}`,
    );
  }
  return response.json();
}

function thaiDate(seconds) {
  return (
    new Date((seconds + 7 * 3600) * 1000).toISOString().slice(0, 19) + '+07:00'
  );
}

async function waitForFinality(db, { operationId, couponTypeId }) {
  const deadline = Date.now() + 120000;
  let state;
  do {
    const { rows } = await db.query(
      `SELECT o.status AS operation, t.status AS coupon, t.name,
              t.face_value::text, t.total_supply, q.sent_at,
              a.outcome AS worker, s.tx_hash, s.signer_address,
              c.contract_address, c.chain_type_id, c.deployed_tx_hash
       FROM operation o
       JOIN coupon_type t ON t.id = o.subject_id
       JOIN outbox q ON q.operation_id = o.id AND q.topic = 'coupon.type.create.v1'
       JOIN operation_step s ON s.operation_id = o.id AND s.name = 'createCouponType'
       LEFT JOIN worker_attempt a ON a.outbox_id = q.id AND a.outcome = 'SUCCEEDED'
       LEFT JOIN coupon_type_chain c ON c.coupon_type_id = t.id
       WHERE o.id = $1 AND t.id = $2 AND t.merchant_id = 'mch_swagger01'`,
      [operationId, couponTypeId],
    );
    state = rows[0];
    if (state?.operation === 'FINALIZED' && state.coupon === 'LIVE')
      return state;
    await wait(1000);
  } while (Date.now() < deadline);
  throw new Error(
    `Finality timeout for ${operationId} ${JSON.stringify(state)}`,
  );
}

const { accessToken } = await post(
  '/api/v1/auth/login',
  {
    email: 'owner@shop.example',
    password: 'correct-horse-battery-staple',
  },
  200,
);
const start = Math.floor(Date.now() / 1000) + 300;
const end = start + 86400;
const draft = {
  name: `Compose coupon ${randomUUID()}`,
  faceValue: '100000000000000000000',
  totalSupply: 10,
  startsAt: thaiDate(start),
  expiresAt: thaiDate(end),
};
const accepted = await post('/v1/coupon-types', draft, 202, {
  Authorization: `Bearer ${accessToken}`,
  'Idempotency-Key': randomUUID(),
});
assert.equal(accepted.status, 'REQUESTED');
console.log(accepted);

const db = new pg.Client({ connectionString: DATABASE_URL });
const provider = new JsonRpcProvider(RPC_URL, undefined, { batchMaxCount: 1 });
try {
  await db.connect();
  const state = await waitForFinality(db, accepted);
  assert.ok(state.sent_at);
  assert.equal(state.worker, 'SUCCEEDED');
  assert.equal(state.name, draft.name);
  assert.equal(state.face_value, draft.faceValue);
  assert.equal(Number(state.total_supply), draft.totalSupply);
  assert.equal(state.contract_address, deployment.couponAddress);
  assert.equal(state.deployed_tx_hash, state.tx_hash);

  const coupon = new Contract(deployment.couponAddress, couponAbi, provider);
  const marketplace = new Contract(
    deployment.marketplaceAddress,
    marketplaceAbi,
    provider,
  );
  assert.equal(
    (await coupon.marketplace()).toLowerCase(),
    deployment.marketplaceAddress,
  );
  assert.equal(
    (await marketplace.couponContract()).toLowerCase(),
    deployment.couponAddress,
  );
  const id = BigInt(state.chain_type_id);
  const receipt = await provider.getTransactionReceipt(state.tx_hash);
  assert.equal(receipt?.status, 1);
  assert.equal(receipt.to.toLowerCase(), deployment.couponAddress);
  assert.equal(receipt.from, await coupon.owner());
  assert.equal(receipt.from.toLowerCase(), state.signer_address);
  const event = receipt.logs
    .filter((log) => log.address === receipt.to)
    .map((log) => coupon.interface.parseLog(log))
    .find((log) => log?.name === 'CouponTypeCreated');
  assert.equal(event?.args.typeId, id);
  assert.equal(event.args.name, draft.name);
  assert.deepEqual(Array.from(await coupon.getCouponData(id)), [
    draft.name,
    BigInt(start),
    BigInt(end),
    0n,
    0n,
  ]);
  console.log({ ...state, event: event.name, block: receipt.blockNumber });
} finally {
  provider.destroy();
  await db.end();
}
