const { generateKeyPairSync, randomUUID } = require('node:crypto');
const { createServer } = require('node:http');

const keys = new Map();
const keySpec = 'ECC_SECG_P256K1';
const keyUsage = 'SIGN_VERIFY';

function reply(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/x-amz-json-1.1' });
  response.end(JSON.stringify(body));
}

async function handle(request, response) {
  if (request.method === 'GET' && request.url === '/healthz') {
    return reply(response, 200, { ready: true });
  }

  const reference = /^\/fixture\/key-count\/([0-9a-f]{64})$/.exec(request.url);
  if (request.method === 'GET' && reference) {
    const description = 'Merchant wallet signup ' + reference[1];
    const count = [...keys.values()].filter((key) => key.description === description).length;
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
      const arn = 'arn:aws:kms:ap-southeast-1:000000000000:key/' + id;
      const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
      keys.set(arn, {
        description: input.Description,
        publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
      });
      return reply(response, 200, {
        KeyMetadata: { Arn: arn, KeyId: id, KeySpec: keySpec, KeyUsage: keyUsage },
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

createServer((request, response) => {
  handle(request, response).catch(() =>
    reply(response, 400, { __type: 'ValidationException' }),
  );
}).listen(4566, '0.0.0.0');
