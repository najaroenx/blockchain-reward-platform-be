const { generateKeyPairSync, randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { setTimeout: delayMs } = require('node:timers/promises');
const { SigningKey } = require('ethers');

const keySpec = 'ECC_SECG_P256K1';
const keyUsage = 'SIGN_VERIFY';

function encodeDerInteger(hexValue) {
  const raw = Buffer.from(hexValue.slice(2), 'hex');
  let start = 0;
  while (start < raw.length - 1 && raw[start] === 0) {
    start += 1;
  }
  const trimmed = raw.subarray(start);
  const body =
    (trimmed[0] & 0x80) !== 0
      ? Buffer.concat([Buffer.from([0x00]), trimmed])
      : trimmed;
  return Buffer.concat([Buffer.from([0x02, body.length]), body]);
}

function encodeDerSignature(rHex, sHex) {
  const seqBody = Buffer.concat([
    encodeDerInteger(rHex),
    encodeDerInteger(sHex),
  ]);
  return Buffer.concat([Buffer.from([0x30, seqBody.length]), seqBody]);
}

function reply(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/x-amz-json-1.1' });
  response.end(JSON.stringify(body));
}

function createKmsLocalServer(options = {}) {
  const region = options.region ?? process.env.AWS_REGION ?? 'ap-southeast-1';
  let latencyMs = Number(options.latencyMs ?? process.env.KMS_LATENCY_MS ?? '0');
  const keys = new Map();

  function findKey(keyId) {
    if (typeof keyId !== 'string' || !keyId) return null;
    const direct = keys.get(keyId);
    if (direct) return { arn: keyId, ...direct };
    for (const [arn, entry] of keys.entries()) {
      if (arn.endsWith('/' + keyId)) {
        return { arn, ...entry };
      }
    }
    return null;
  }

  async function handle(request, response) {
    if (request.method === 'GET' && request.url === '/healthz') {
      return reply(response, 200, { ready: true, keys: keys.size });
    }

    const reference = /^\/fixture\/key-count\/([0-9a-f]{64})$/.exec(
      request.url ?? '',
    );
    if (request.method === 'GET' && reference) {
      const description = 'Merchant wallet signup ' + reference[1];
      const count = [...keys.values()].filter(
        (key) => key.description === description,
      ).length;
      return reply(response, 200, { count });
    }

    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));

    if (latencyMs > 0) {
      await delayMs(latencyMs);
    }

    switch (request.headers['x-amz-target']) {
      case 'TrentService.CreateKey': {
        if (input.KeySpec !== keySpec || input.KeyUsage !== keyUsage) {
          return reply(response, 400, { __type: 'ValidationException' });
        }
        const id = randomUUID();
        const arn = `arn:aws:kms:${region}:000000000000:key/${id}`;
        const { privateKey, publicKey } = generateKeyPairSync('ec', {
          namedCurve: 'secp256k1',
        });
        const jwk = privateKey.export({ format: 'jwk' });
        const privateKeyHex =
          '0x' +
          Buffer.from(jwk.d, 'base64url').toString('hex').padStart(64, '0');
        keys.set(arn, {
          description: input.Description ?? '',
          publicKey: publicKey
            .export({ format: 'der', type: 'spki' })
            .toString('base64'),
          privateKeyHex,
        });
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
        const found = findKey(input.KeyId);
        if (!found) return reply(response, 400, { __type: 'NotFoundException' });
        return reply(response, 200, {
          KeyId: found.arn,
          KeySpec: keySpec,
          KeyUsage: keyUsage,
          PublicKey: found.publicKey,
        });
      }
      case 'TrentService.Sign': {
        const found = findKey(input.KeyId);
        if (!found || typeof found.privateKeyHex !== 'string') {
          return reply(response, 400, { __type: 'NotFoundException' });
        }
        if (
          input.MessageType !== 'DIGEST' ||
          input.SigningAlgorithm !== 'ECDSA_SHA_256' ||
          typeof input.Message !== 'string'
        ) {
          return reply(response, 400, { __type: 'ValidationException' });
        }
        const digestBytes = Buffer.from(input.Message, 'base64');
        if (digestBytes.length !== 32) {
          return reply(response, 400, { __type: 'ValidationException' });
        }
        const sig = new SigningKey(found.privateKeyHex).sign(digestBytes);
        const der = encodeDerSignature(sig.r, sig.s);
        return reply(response, 200, {
          KeyId: found.arn,
          Signature: der.toString('base64'),
          SigningAlgorithm: 'ECDSA_SHA_256',
        });
      }
      default:
        return reply(response, 400, { __type: 'UnknownOperationException' });
    }
  }

  const server = createServer((request, response) => {
    handle(request, response).catch(() =>
      reply(response, 400, { __type: 'ValidationException' }),
    );
  });

  return {
    server,
    keys,
    setLatencyMs(next) {
      latencyMs = next;
    },
  };
}

module.exports = { createKmsLocalServer };

if (require.main === module) {
  const port = Number(process.env.KMS_PORT ?? '4566');
  const { server } = createKmsLocalServer();
  server.listen(port, '0.0.0.0');
}
