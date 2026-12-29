const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { Client } = require('pg');

const apiOrigin = 'http://127.0.0.1:3000';
const registerUrl = `${apiOrigin}/api/v1/auth/register`;
const loginUrl = `${apiOrigin}/api/v1/auth/login`;
const signupUrl = `${apiOrigin}/api/v1/merchants`;
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

async function registerAndLogin(email, password, displayName) {
  const reg = await fetch(registerUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password, displayName }),
    signal: AbortSignal.timeout(20000),
  });
  assert.equal(reg.status, 201, 'Expected HTTP 201 on /api/v1/auth/register');
  const regBody = await reg.json();

  const login = await fetch(loginUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(20000),
  });
  assert.equal(login.status, 200, 'Expected HTTP 200 on /api/v1/auth/login');
  const loginBody = await login.json();

  return {
    adminId: regBody.adminId,
    accessToken: loginBody.accessToken,
  };
}

async function signup(accessToken, body, key) {
  const response = await fetch(signupUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': key,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    body: await response.json(),
  };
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
  const { adminId, accessToken } = await registerAndLogin(
    `${id}@example.test`,
    'local-fixture-password',
    'Smoke Test',
  );
  const body = { name: 'Local smoke ' + id };
  const key = randomUUID();
  const scope = 'merchant_admin:' + adminId;
  const reference = sha256(JSON.stringify([scope, key]));
  const responses = await Promise.all(
    Array.from({ length: 20 }, () => signup(accessToken, body, key)),
  );
  const first = responses.find(({ status }) => status === 201);
  assert.ok(first, 'Expected HTTP 201 for at least one request');
  for (const response of responses) {
    if (response.status === 201) {
      assert.deepEqual(response.body, first.body);
    } else {
      assert.deepEqual(
        [response.status, response.body.error?.code, response.retryAfter],
        [409, 'IDEMPOTENCY_KEY_IN_PROGRESS', '1'],
      );
    }
  }
  assert.equal(first.body.status, 'PENDING');
  assert.deepEqual(first.body.admin, { adminId });
  assert.equal(first.body.wallet.ready, false);
  assert.equal(first.body.provisioning.status, 'PENDING');

  const replay = await signup(accessToken, body, key);
  assert.deepEqual(replay.body, first.body);
  assert.equal(replay.status, 201);

  const conflicting = await signup(
    accessToken,
    { name: 'Changed ' + id },
    key,
  );
  assert.deepEqual(
    [conflicting.status, conflicting.body.error?.code],
    [409, 'IDEMPOTENCY_KEY_REUSED'],
  );

  const secondShop = await signup(
    accessToken,
    { name: 'Second ' + id },
    randomUUID(),
  );
  assert.deepEqual(
    [secondShop.status, secondShop.body.error?.code],
    [409, 'ADMIN_ALREADY_HAS_MERCHANT'],
  );

  const kms = await fetch('http://kms-local:4566/fixture/key-count/' + reference, {
    signal: AbortSignal.timeout(5000),
  });
  assert.ok(kms.ok);
  assert.deepEqual(await kms.json(), { count: 1 });
  await expectOneQueuedSignup(scope, key, first.body);
  console.log('PASS 20 concurrent signups, one KMS key and one outbox entry');
  console.log('PASS HTTP 201 replay and HTTP 409 for conflict / second merchant');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
