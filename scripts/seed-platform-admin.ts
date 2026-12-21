import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Client } from 'pg';
import { Argon2PasswordHasher } from '../apps/api/src/auth/infrastructure/hashing/argon2-password-hasher';

async function seed() {
  const connectionString = process.env.DATABASE_URL;
  if (
    !connectionString ||
    process.env.APP_ENV !== 'development' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(
      new URL(connectionString).hostname,
    )
  ) {
    throw new Error('Use a local development database only.');
  }
  const username = process.argv[2]?.trim().toLowerCase();
  if (!username || username.length > 100 || process.stdin.isTTY) {
    throw new Error(
      'Pass a username as argument and pipe the password via stdin.',
    );
  }
  const input = createInterface({ input: process.stdin });
  const { value: password } = await input[Symbol.asyncIterator]().next();
  input.close();
  if (!password || password.length > 256)
    throw new Error('Invalid password length.');
  const hasher = new Argon2PasswordHasher();
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(
      'INSERT INTO platform_admin(id,username,password_hash) VALUES ($1,$2,$3) ON CONFLICT (username) DO NOTHING',
      ['plat_' + randomUUID(), username, await hasher.hash(password)],
    );
    const {
      rows: [account],
    } = await client.query<{ password_hash: string }>(
      'SELECT password_hash FROM platform_admin WHERE username=$1 AND disabled_at IS NULL',
      [username],
    );
    if (!account || !(await hasher.verify(account.password_hash, password)))
      throw new Error(
        'Existing account disabled or credentials differ. No changes made.',
      );
    console.log('Local platform administrator verified.');
  } finally {
    await client.end();
  }
}
void seed().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Seed failed');
  process.exitCode = 1;
});
