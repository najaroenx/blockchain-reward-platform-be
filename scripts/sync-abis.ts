import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';

const CONTRACT_REPOSITORY_URL =
  'https://github.com/corp-ais/blockchain-coupon-marketplace-loyalty';
const PINNED_CONTRACT_REVISION = '1dc42d555046830c7320e46052696f62ab380dad';
const DEFAULT_DEPLOYMENT_STATUS = 'unverified';
const CONTRACT_NAMES = [
  'Coupon',
  'Marketplace',
  'MarketplaceUpgradeable',
  'THB',
  'Vault',
] as const;
const JSON_INDENT_SPACES = 2;
const MANIFEST_FILENAME = 'manifest.json';
const SHA256_ALGORITHM = 'sha256';
const HEX_COMMIT_PATTERN = /^[0-9a-fA-F]{7,40}$/;

const DEFAULT_CONTRACT_REPO_PATH = resolve(
  __dirname,
  '..',
  '..',
  'blockchain-coupon-marketplace-loyalty',
);
const TARGET_ABI_DIRECTORY = resolve(
  __dirname,
  '..',
  'libs',
  'contracts',
  'src',
  'abi',
);

const cliOptionsSchema = z.object({
  repo: z.string().min(1),
  revision: z.string().regex(HEX_COMMIT_PATTERN),
  check: z.boolean(),
});

const abiFragmentArraySchema = z
  .array(z.record(z.string(), z.unknown()))
  .min(1);

interface CliOptions {
  readonly repo: string;
  readonly revision: string;
  readonly check: boolean;
}

function parseCliOptions(): CliOptions {
  const parsedArguments = parseArgs({
    options: {
      repo: { type: 'string', default: DEFAULT_CONTRACT_REPO_PATH },
      revision: { type: 'string', default: PINNED_CONTRACT_REVISION },
      check: { type: 'boolean', default: false },
    },
  });
  return cliOptionsSchema.parse(parsedArguments.values);
}

// Security (OWASP A03 Injection): Uses execFileSync without shell interpolation and validates commit format via HEX_COMMIT_PATTERN.
function readGitOutput(
  repositoryPath: string,
  gitArguments: readonly string[],
): string {
  if (!existsSync(repositoryPath)) {
    throw new Error(
      `Contract repository path does not exist: ${repositoryPath}`,
    );
  }
  return execFileSync('git', gitArguments, {
    cwd: repositoryPath,
    encoding: 'utf8',
  });
}

function readFormattedAbiJson(
  repositoryPath: string,
  resolvedRevision: string,
  contractName: string,
): string {
  const rawJson = readGitOutput(repositoryPath, [
    'show',
    `${resolvedRevision}:abi/${contractName}.json`,
  ]);
  const parsedAbi = abiFragmentArraySchema.parse(JSON.parse(rawJson));
  return `${JSON.stringify(parsedAbi, null, JSON_INDENT_SPACES)}\n`;
}

function computeSha256Hex(fileContent: string): string {
  return createHash(SHA256_ALGORITHM).update(fileContent, 'utf8').digest('hex');
}

function buildReferenceFiles(
  repositoryPath: string,
  requestedRevision: string,
): ReadonlyMap<string, string> {
  const resolvedRevision = readGitOutput(repositoryPath, [
    'rev-parse',
    requestedRevision,
  ]).trim();
  const generatedFiles = new Map<string, string>();
  const contractHashes: Record<string, string> = {};

  for (const contractName of CONTRACT_NAMES) {
    const fileName = `${contractName}.json`;
    const formattedContent = readFormattedAbiJson(
      repositoryPath,
      resolvedRevision,
      contractName,
    );
    generatedFiles.set(fileName, formattedContent);
    contractHashes[fileName] = computeSha256Hex(formattedContent);
  }

  const manifestPayload = {
    repository: CONTRACT_REPOSITORY_URL,
    revision: resolvedRevision,
    deployment_status: DEFAULT_DEPLOYMENT_STATUS,
    contracts: contractHashes,
  };
  generatedFiles.set(
    MANIFEST_FILENAME,
    `${JSON.stringify(manifestPayload, null, JSON_INDENT_SPACES)}\n`,
  );
  return generatedFiles;
}

function verifyExistingAbiFiles(
  expectedFiles: ReadonlyMap<string, string>,
): void {
  const driftedFileNames: string[] = [];
  for (const [fileName, expectedContent] of expectedFiles.entries()) {
    const targetFilePath = join(TARGET_ABI_DIRECTORY, fileName);
    if (
      !existsSync(targetFilePath) ||
      readFileSync(targetFilePath, 'utf8') !== expectedContent
    ) {
      driftedFileNames.push(fileName);
    }
  }
  if (driftedFileNames.length > 0) {
    throw new Error(
      `Contract ABI drift detected: ${driftedFileNames.join(', ')}`,
    );
  }
}

function writeAbiFiles(expectedFiles: ReadonlyMap<string, string>): void {
  mkdirSync(TARGET_ABI_DIRECTORY, { recursive: true });
  for (const [fileName, fileContent] of expectedFiles.entries()) {
    writeFileSync(join(TARGET_ABI_DIRECTORY, fileName), fileContent, 'utf8');
  }
}

function run(): void {
  const options = parseCliOptions();
  const expectedFiles = buildReferenceFiles(options.repo, options.revision);
  if (options.check) {
    verifyExistingAbiFiles(expectedFiles);
    process.stdout.write(
      `Contract ABIs match ${options.revision}; deployment remains unverified.\n`,
    );
    return;
  }
  writeAbiFiles(expectedFiles);
  process.stdout.write(
    `Synced ${CONTRACT_NAMES.length} contract ABIs from ${options.revision} into libs/contracts/src/abi.\n`,
  );
}

try {
  run();
} catch (error: unknown) {
  const errorMessage =
    error instanceof Error
      ? error.message
      : 'Failed to synchronize contract ABIs.';
  process.stderr.write(`${errorMessage}\n`);
  process.exitCode = 1;
}
