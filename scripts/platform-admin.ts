import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { Client } from 'pg';
import { Argon2PasswordHasher } from '../apps/api/src/auth/infrastructure/hashing/argon2-password-hasher';

export interface CliInputStream extends NodeJS.ReadableStream {
  readonly isTTY?: boolean;
}

export interface CliOutputStream {
  write(chunk: string): boolean | void;
}

const CREATE_USAGE_MESSAGE =
  'Pass only "create <username>" and pipe the password via standard input.';
const USERNAME_PATTERN = /^[a-z0-9._-]+$/;

function validateDatabaseUrl(raw: string | undefined): string {
  if (!raw) {
    throw new Error('DATABASE_URL is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      'DATABASE_URL must be a valid postgres:// or postgresql:// URL.',
    );
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(
      'DATABASE_URL must use postgres:// or postgresql:// protocol.',
    );
  }
  return raw;
}

function normalizeAndValidateUsername(raw: string): string {
  const username = raw.trim().toLowerCase();
  if (
    username.length < 1 ||
    username.length > 100 ||
    !USERNAME_PATTERN.test(username)
  ) {
    throw new Error(
      'Username must be 1 to 100 characters matching /^[a-z0-9._-]+$/.',
    );
  }
  return username;
}

async function readSingleLinePassword(
  stdinStream: CliInputStream,
): Promise<string> {
  const lines: string[] = [];
  const rl = createInterface({
    input: stdinStream,
    crlfDelay: Infinity,
  });
  try {
    for await (const line of rl) {
      lines.push(line);
      if (lines.length > 1) {
        throw new Error('Password input must be a single line.');
      }
    }
  } finally {
    rl.close();
  }
  return lines[0] ?? '';
}

export async function runPlatformAdminCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  stdinStream: CliInputStream = process.stdin,
  stdoutStream: CliOutputStream = process.stdout,
): Promise<void> {
  const command = args[0];

  if (command === 'create') {
    if (args.length !== 2 || args.some((arg) => arg.startsWith('-'))) {
      throw new Error(CREATE_USAGE_MESSAGE);
    }
    if (stdinStream.isTTY) {
      throw new Error(CREATE_USAGE_MESSAGE);
    }
    const connectionString = validateDatabaseUrl(env.DATABASE_URL);
    const username = normalizeAndValidateUsername(args[1]);
    const password = await readSingleLinePassword(stdinStream);
    if (password.length < 12 || password.length > 256) {
      throw new Error('Password must be between 12 and 256 characters.');
    }

    const passwordHash = await new Argon2PasswordHasher().hash(password);
    const id = 'plat_' + randomUUID().replace(/-/g, '').slice(0, 12);

    const client = new Client({ connectionString });
    await client.connect();
    try {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO platform_admin (id, username, password_hash)
         VALUES ($1, $2, $3)
         ON CONFLICT (username) DO NOTHING
         RETURNING id`,
        [id, username, passwordHash],
      );
      if (rows.length === 0) {
        throw new Error('Platform administrator username already exists.');
      }
      stdoutStream.write(
        `Created platform administrator ${username} (${rows[0].id}).\n`,
      );
    } finally {
      await client.end();
    }
    return;
  }

  if (command === 'disable') {
    if (args.length !== 2 || args.some((arg) => arg.startsWith('-'))) {
      throw new Error('Pass only "disable <username>".');
    }
    const connectionString = validateDatabaseUrl(env.DATABASE_URL);
    const username = normalizeAndValidateUsername(args[1]);

    const client = new Client({ connectionString });
    await client.connect();
    try {
      const { rows } = await client.query<{ id: string }>(
        `UPDATE platform_admin
            SET disabled_at = COALESCE(disabled_at, now())
          WHERE username = $1
         RETURNING id`,
        [username],
      );
      if (rows.length === 0) {
        throw new Error('Platform administrator not found.');
      }
      stdoutStream.write(
        `Disabled platform administrator ${username} (${rows[0].id}).\n`,
      );
    } finally {
      await client.end();
    }
    return;
  }

  throw new Error('Usage: platform-admin <create|disable> <username>');
}

if (require.main === module) {
  void runPlatformAdminCli(process.argv.slice(2)).catch((error: unknown) => {
    const message =
      error instanceof Error ? error.message : 'Platform admin command failed.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
