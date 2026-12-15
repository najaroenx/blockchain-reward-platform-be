const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { Client } = require('pg');

const signupUrl = 'http://127.0.0.1:3000/api/v1/merchants';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

async function signup(body, key) {
  const response = await fetch(signupUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  return { status: response.status, body: await response.json() };
}

async function expectOneQueuedSignup(scope, key, response) {
  const postgres = new Client({ connectionString: process.env.DATABASE_URL });
  await postgres.connect();
  try {
    const { rows } = await postgres.query(
      `SELECT m.status, w.address, w.kms_key_ref, o.status AS operation_status,
              q.topic, i.response_status
         FROM idempotency_key i
         JOIN operation o ON o.id = i.operation_id
         JOIN merchant m ON m.id = o.subject_id
         JOIN wallet w ON w.owner_id = m.id AND w.owner_kind = 'MERCHANT'
         JOIN outbox q ON q.operation_id = o.id
        WHERE i.scope = $1 AND i.key = $2 AND o.id = $3`,
      [scope, key, response.provisioning.operationId],
    );
    assert.equal(rows.length, 1, 'Expected one wallet, operation and outbox row');
    assert.match(rows[0].kms_key_ref, /^kms:\/\/arn:aws:kms:ap-southeast-1:000000000000:key\//);
    assert.equal(rows[0].address, response.wallet.address);
    assert.equal(rows[0].status, 'PENDING');
    assert.equal(rows[0].operation_status, 'PENDING');
    assert.equal(rows[0].topic, 'merchant.provision.v1');
    assert.equal(rows[0].response_status, 201);
  } finally {
    await postgres.end();
  }
}

async function main() {
  const id = randomUUID();
  const body = {
    name: 'Local smoke ' + id,
    admin: {
      email: id + '@example.test',
      password: 'local-fixture-password',
      displayName: 'Smoke Test',
    },
  };
  const key = randomUUID();
  const scope = 'anon:' + sha256(body.admin.email);
  const reference = sha256(JSON.stringify([scope, key]));
  const responses = await Promise.all(Array.from({ length: 20 }, () => signup(body, key)));
  const first = responses.find(({ status }) => status === 201);
  assert.ok(first, 'Expected HTTP 201 for at least one request');
  for (const response of responses) {
    if (response.status === 201) {
      assert.deepEqual(response.body, first.body);
    } else {
      assert.deepEqual(
        [response.status, response.body.error?.code],
        [409, 'IDEMPOTENCY_KEY_IN_PROGRESS'],
      );
    }
  }
  assert.equal(first.body.status, 'PENDING');
  assert.equal(first.body.provisioning.status, 'PENDING');

  const replay = await signup(body, key);
  assert.deepEqual(replay, first);
  const conflicting = await signup({ ...body, name: 'Changed ' + id }, key);
  assert.deepEqual([conflicting.status, conflicting.body.error?.code], [409, 'IDEMPOTENCY_KEY_REUSED']);

  const kms = await fetch('http://kms-local:4566/fixture/key-count/' + reference, {
    signal: AbortSignal.timeout(5000),
  });
  assert.ok(kms.ok);
  assert.deepEqual(await kms.json(), { count: 1 });
  await expectOneQueuedSignup(scope, key, first.body);
  console.log('PASS 20 concurrent signups, one KMS key and one outbox entry');
  console.log('PASS HTTP 201 replay and HTTP 409 for a changed payload');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
