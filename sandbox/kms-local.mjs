import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';

const dataDir = process.env.SANDBOX_DATA_DIR ?? '/data';
const keysFile = join(dataDir, 'kms-keys.json');
const port = Number(process.env.KMS_PORT ?? '4566');
const region = process.env.AWS_REGION ?? 'ap-southeast-1';

const keySpec = 'ECC_SECG_P256K1';
const keyUsage = 'SIGN_VERIFY';

const keys = new Map();

function loadKeys() {
  if (!existsSync(keysFile)) return;
  const parsed = JSON.parse(readFileSync(keysFile, 'utf8'));
  for (const [arn, entry] of Object.entries(parsed)) {
    keys.set(arn, entry);
  }
}

function saveKeys() {
  mkdirSync(dirname(keysFile), { recursive: true });
  writeFileSync(
    keysFile,
    `${JSON.stringify(Object.fromEntries(keys), null, 2)}\n`,
    { mode: 0o600 },
  );
}

function reply(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/x-amz-json-1.1' });
  response.end(JSON.stringify(body));
}

async function handle(request, response) {
  if (request.method === 'GET' && request.url === '/healthz') {
    return reply(response, 200, { ready: true, keys: keys.size });
  }

  const reference = /^\/fixture\/key-count\/([0-9a-f]{64})$/.exec(
    request.url ?? '',
  );
  if (request.method === 'GET' && reference) {
    const description = `Merchant wallet signup ${reference[1]}`;
    const count = [...keys.values()].filter(
      (key) => key.description === description,
    ).length;
    return reply(response, 200, { count });
  }

  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));

  switch (request.headers['x-amz-target']) {
    case 'TrentService.CreateKey': {
      if (input.KeySpec !== keySpec || input.KeyUsage !== keyUsage) {
        return reply(response, 400, { __type: 'ValidationException' });
      }
      const id = randomUUID();
      const arn = `arn:aws:kms:${region}:000000000000:key/${id}`;
      const { publicKey } = generateKeyPairSync('ec', {
        namedCurve: 'secp256k1',
      });
      keys.set(arn, {
        description: input.Description ?? '',
        publicKey: publicKey
          .export({ format: 'der', type: 'spki' })
          .toString('base64'),
      });
      saveKeys();
      return reply(response, 200, {
        KeyMetadata: {
          Arn: arn,
          KeyId: id,
          KeySpec: keySpec,
          KeyUsage: keyUsage,
        },
      });
    }
    case 'TrentService.GetPublicKey': {
      const key = keys.get(input.KeyId);
      if (!key) return reply(response, 400, { __type: 'NotFoundException' });
      return reply(response, 200, {
        KeyId: input.KeyId,
        KeySpec: keySpec,
        KeyUsage: keyUsage,
        PublicKey: key.publicKey,
      });
    }
    default:
      return reply(response, 400, { __type: 'UnknownOperationException' });
  }
}

loadKeys();
createServer((request, response) => {
  handle(request, response).catch(() =>
    reply(response, 400, { __type: 'ValidationException' }),
  );
}).listen(port, '0.0.0.0', () => {
  console.log(`[sandbox-kms] Local AWS KMS emulator listening on 0.0.0.0:${port}`);
});
