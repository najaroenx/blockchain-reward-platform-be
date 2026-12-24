import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const CONTRACTS = ['THB', 'Coupon', 'Vault', 'Marketplace'] as const;

const sourceRepoDir =
  process.env.CONTRACT_REPO_DIR ??
  resolve(__dirname, '..', '..', 'blockchain-coupon-marketplace-loyalty');
const artifactsRoot = join(sourceRepoDir, 'artifacts', 'contracts');
const outputDir =
  process.env.SANDBOX_CONTRACTS_DIR ??
  resolve(__dirname, '..', 'sandbox', 'contracts');

function syncSandboxContracts(): void {
  if (!existsSync(artifactsRoot)) {
    throw new Error(
      `Compiled Hardhat artifacts directory not found: ${artifactsRoot}`,
    );
  }
  mkdirSync(outputDir, { recursive: true });

  for (const name of CONTRACTS) {
    const artifactPath = join(artifactsRoot, `${name}.sol`, `${name}.json`);
    const raw = JSON.parse(readFileSync(artifactPath, 'utf8')) as {
      contractName: string;
      abi: unknown[];
      bytecode: string;
    };
    if (!raw.bytecode || raw.bytecode === '0x') {
      throw new Error(`Missing bytecode in ${artifactPath}`);
    }
    const slim = {
      contractName: raw.contractName,
      abi: raw.abi,
      bytecode: raw.bytecode,
    };
    const targetPath = join(outputDir, `${name}.json`);
    writeFileSync(targetPath, `${JSON.stringify(slim, null, 2)}\n`, 'utf8');
  }
}

syncSandboxContracts();
