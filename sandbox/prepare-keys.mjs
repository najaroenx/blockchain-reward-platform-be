import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { keccak256, toUtf8Bytes } from 'ethers';

const validatorKeyPath =
  process.env.SANDBOX_VALIDATOR_KEY_FILE ?? '/data/besu/validator.key';
const jwtPemPath =
  process.env.SANDBOX_AUTH_PEM_FILE ?? '/data/auth-signing-key.pem';

mkdirSync(dirname(validatorKeyPath), { recursive: true });
mkdirSync(dirname(jwtPemPath), { recursive: true });

if (!existsSync(validatorKeyPath)) {
  // Deterministic SANDBOX-ONLY QBFT validator key matching genesis.json extraData.
  const validatorKey = keccak256(
    toUtf8Bytes('reward-platform-sandbox-besu-validator-v1'),
  );
  writeFileSync(validatorKeyPath, `${validatorKey}\n`, { mode: 0o600 });
}

if (!existsSync(jwtPemPath)) {
  const { privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  writeFileSync(jwtPemPath, privateKey, { mode: 0o600 });
}
