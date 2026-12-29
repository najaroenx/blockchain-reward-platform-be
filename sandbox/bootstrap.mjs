import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import argon2 from 'argon2';
import {
  ContractFactory,
  JsonRpcProvider,
  keccak256,
  Network,
  parseEther,
  toUtf8Bytes,
  Wallet,
} from 'ethers';
import pg from 'pg';
import { DataSource } from 'typeorm';

const { Client } = pg;

const databaseUrl =
  process.env.DATABASE_URL ??
  'postgresql://reward:local-development-only@127.0.0.1:5432/reward';
const rpcUrl = process.env.RPC_URL ?? 'http://127.0.0.1:8545';
const expectedChainId = BigInt(process.env.CHAIN_ID ?? '235');
const contractsDir =
  process.env.SANDBOX_CONTRACTS_DIR ?? '/app/sandbox/contracts';
const migrationsDir =
  process.env.SANDBOX_MIGRATIONS_DIR ?? '/app/dist/migrations';
const dataDir = process.env.SANDBOX_DATA_DIR ?? '/data';
const splitBackend = process.env.SANDBOX_SPLIT_BACKEND === 'true';
const deploymentFile = join(dataDir, 'deployment.json');
const envOutputFile = join(dataDir, 'sandbox.env');

// Deterministic SANDBOX-ONLY private keys for the local demo accounts.
const ownerKey = keccak256(
  toUtf8Bytes('reward-platform-sandbox-platform-owner-v1'),
);
const merchantKey = keccak256(
  toUtf8Bytes('reward-platform-sandbox-demo-merchant-v1'),
);

const seedCodeIds = Array.from(
  { length: 20 },
  (_, index) => `cc_seed_${String(index + 1).padStart(2, '0')}`,
);

function sha256Hex(value) {
  return '0x' + createHash('sha256').update(value, 'utf8').digest('hex');
}

function loadArtifact(name) {
  return JSON.parse(readFileSync(join(contractsDir, `${name}.json`), 'utf8'));
}

async function waitForPostgres() {
  for (let attempt = 1; attempt <= 60; attempt++) {
    const client = new Client({ connectionString: databaseUrl });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch {
      await client.end().catch(() => undefined);
      await wait(1_000);
    }
  }
  throw new Error('Timed out waiting for PostgreSQL');
}

async function waitForChain(provider) {
  for (let attempt = 1; attempt <= 60; attempt++) {
    try {
      const [chainId, blockNumber] = await Promise.all([
        provider.send('eth_chainId', []),
        provider.getBlockNumber(),
      ]);
      if (BigInt(chainId) === expectedChainId && blockNumber >= 1) {
        return;
      }
    } catch {
      // chain RPC still starting up
    }
    await wait(1_000);
  }
  throw new Error('Timed out waiting for chain RPC to produce block >= 1');
}

async function runMigrations() {
  const ds = new DataSource({
    type: 'postgres',
    url: databaseUrl,
    migrations: [join(migrationsDir, '*.js')],
    migrationsTableName: 'typeorm_migrations',
  });
  await ds.initialize();
  try {
    await ds.runMigrations();
  } finally {
    await ds.destroy();
  }
}

async function ensureContractsDeployed(provider) {
  const ownerWallet = new Wallet(ownerKey, provider);
  const merchantWallet = new Wallet(merchantKey, provider);

  const saved = existsSync(deploymentFile)
    ? JSON.parse(readFileSync(deploymentFile, 'utf8'))
    : null;
  const code = saved ? await provider.getCode(saved.couponAddress) : '0x';
  const reusable = code !== '0x' && keccak256(code) === saved.couponRuntimeHash;
  if (splitBackend) {
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      const {
        rows: [seed],
      } = await client.query(
        "SELECT contract_address, deployed_tx_hash FROM coupon_type_chain WHERE coupon_type_id = 'ct_seed01'",
      );
      if (
        seed &&
        (!reusable ||
          seed.contract_address !== saved.couponAddress ||
          seed.deployed_tx_hash !== saved.seedCouponDeployedTxHash)
      ) {
        throw new Error(
          'Local chain, deployment and PostgreSQL data do not match. Restore matching volumes or use fresh local volumes together.',
        );
      }
    } finally {
      await client.end();
    }
  }

  if (reusable) {
    if (
      splitBackend &&
      (await provider.getBlock(saved.indexerStartBlock))?.hash !==
        saved.indexerStartBlockHash
    ) {
      throw new Error(
        'Local chain does not match the saved indexer start block.',
      );
    }
    console.log(
      `[sandbox-bootstrap] Reusing existing contract deployment at Coupon=${saved.couponAddress}`,
    );
    return { ...saved, ownerWallet, merchantWallet };
  }

  console.log(
    '[sandbox-bootstrap] Deploying THB, Coupon, Vault, Marketplace...',
  );
  const thbArt = loadArtifact('THB');
  const couponArt = loadArtifact('Coupon');
  const vaultArt = loadArtifact('Vault');
  const marketplaceArt = loadArtifact('Marketplace');

  const thbFactory = new ContractFactory(
    thbArt.abi,
    thbArt.bytecode,
    ownerWallet,
  );
  const thb = await thbFactory.deploy('Thai Baht Token', 'THB', 18);
  await thb.waitForDeployment();
  const thbAddress = (await thb.getAddress()).toLowerCase();

  const couponFactory = new ContractFactory(
    couponArt.abi,
    couponArt.bytecode,
    ownerWallet,
  );
  const coupon = await couponFactory.deploy('Marketplace Coupons', 'MPC');
  await coupon.waitForDeployment();
  const couponAddress = (await coupon.getAddress()).toLowerCase();

  const vaultFactory = new ContractFactory(
    vaultArt.abi,
    vaultArt.bytecode,
    ownerWallet,
  );
  const vault = await vaultFactory.deploy(thbAddress);
  await vault.waitForDeployment();
  const vaultAddress = (await vault.getAddress()).toLowerCase();

  const marketplaceFactory = new ContractFactory(
    marketplaceArt.abi,
    marketplaceArt.bytecode,
    ownerWallet,
  );
  const marketplace = await marketplaceFactory.deploy(
    thbAddress,
    couponAddress,
    vaultAddress,
  );
  await marketplace.waitForDeployment();
  const marketplaceAddress = (await marketplace.getAddress()).toLowerCase();

  await (await vault.setMarketplace(marketplaceAddress)).wait();
  await (await coupon.setMarketplace(marketplaceAddress)).wait();
  await (await marketplace.addToWhitelist(ownerWallet.address)).wait();
  await (await marketplace.addToWhitelist(merchantWallet.address)).wait();
  await (await thb.mint(ownerWallet.address, parseEther('1000000'))).wait();

  const nowSec = Math.floor(Date.now() / 1000);
  const seedTypeTx = await coupon.createCouponType(
    'Swagger Coupon 100',
    nowSec - 3600,
    nowSec + 180 * 86400,
  );
  const seedTypeReceipt = await seedTypeTx.wait();

  const mintArgs = [merchantWallet.address, 1n, seedCodeIds.length];
  if (coupon.interface.hasFunction('mint(address,uint256,uint256,string[])')) {
    mintArgs.push(seedCodeIds.map((id) => `secret:${id}`));
  }
  await (await coupon.mint(...mintArgs)).wait();

  const runtimeCode = await provider.getCode(couponAddress);
  const couponRuntimeHash = keccak256(runtimeCode);

  const anchorBlockNumber = await provider.getBlockNumber();
  const anchorBlock = await provider.getBlock(anchorBlockNumber);

  const deployment = {
    chainId: Number(expectedChainId),
    thbAddress,
    couponAddress,
    couponRuntimeHash,
    vaultAddress,
    marketplaceAddress,
    seedCouponDeployedBlock: seedTypeReceipt.blockNumber,
    seedCouponDeployedTxHash: seedTypeReceipt.hash.toLowerCase(),
    indexerStartBlock: anchorBlockNumber,
    indexerStartBlockHash: anchorBlock.hash.toLowerCase(),
  };

  mkdirSync(dirname(deploymentFile), { recursive: true });
  writeFileSync(
    deploymentFile,
    `${JSON.stringify(deployment, null, 2)}\n`,
    'utf8',
  );
  console.log(
    `[sandbox-bootstrap] Deployed contracts: THB=${thbAddress}, Coupon=${couponAddress}, Vault=${vaultAddress}, Marketplace=${marketplaceAddress}`,
  );
  return { ...deployment, ownerWallet, merchantWallet };
}

async function seedDatabase(provider, deployment) {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const ownerAddress = deployment.ownerWallet.address.toLowerCase();
    const merchantWalletAddress =
      deployment.merchantWallet.address.toLowerCase();
    const pendingNonce = await provider.getTransactionCount(
      deployment.ownerWallet.address,
      'pending',
    );
    const passwordHash = await argon2.hash('correct-horse-battery-staple', {
      type: argon2.argon2id,
    });

    await client.query('BEGIN');

    // Fast 2-block (~4s) finality policy in sandbox so CouponType promotions to LIVE are immediate.
    await client.query(
      `INSERT INTO finality_config (id, depth_blocks, effective_from, note)
       VALUES ('fin_sandbox', 2, now() + interval '1 second', 'Sandbox fast 2-block finality')
       ON CONFLICT (id) DO NOTHING`,
    );

    await client.query(
      `INSERT INTO signer (address, key_ref, next_nonce, enabled, updated_at)
       VALUES ($1, 'sandbox/local-owner', $2, true, now())
       ON CONFLICT (address) DO UPDATE
         SET next_nonce = GREATEST(signer.next_nonce, EXCLUDED.next_nonce),
             enabled = true,
             updated_at = now()`,
      [ownerAddress, pendingNonce],
    );

    const merchantId = 'mch_swagger01';
    const adminId = 'adm_swagger01';
    const email = 'owner@shop.example';

    await client.query(
      `INSERT INTO merchant (id, name, status, activated_at)
       VALUES ($1, 'Swagger Demo Shop', 'ACTIVE', now())
       ON CONFLICT (id) DO UPDATE
         SET status = 'ACTIVE', activated_at = coalesce(merchant.activated_at, now())`,
      [merchantId],
    );

    await client.query(
      `INSERT INTO merchant_admin (id, merchant_id, email, email_normalized, password_hash, display_name)
       VALUES ($1, $2, $3, $3, $4, 'Shop Owner')
       ON CONFLICT (email_normalized) DO UPDATE
         SET password_hash = EXCLUDED.password_hash, disabled_at = NULL`,
      [adminId, merchantId, email, passwordHash],
    );

    await client.query(
      `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id, status, live_at)
       VALUES ('wal_swagger01', $1, 'sandbox/demo-merchant', 'MERCHANT', $2, 'LIVE', now())
       ON CONFLICT (owner_kind, owner_id) DO UPDATE
         SET status = 'LIVE', live_at = coalesce(wallet.live_at, now())`,
      [merchantWalletAddress, merchantId],
    );

    await client.query(
      `INSERT INTO coupon_type
         (id, merchant_id, name, name_normalized, face_value, total_supply, status, starts_at, expires_at, live_at)
       VALUES ('ct_seed01', $1, 'Swagger Coupon 100', 'swagger coupon 100', '100000000000000000000', 100, 'LIVE',
               now() - interval '1 hour', now() + interval '180 days', now())
       ON CONFLICT (id) DO NOTHING`,
      [merchantId],
    );
    await client.query(
      `INSERT INTO coupon_type_chain
         (coupon_type_id, contract_address, chain_type_id, deployed_block, deployed_tx_hash)
       VALUES ('ct_seed01', $1, '1', $2, $3)
       ON CONFLICT (coupon_type_id) DO NOTHING`,
      [
        deployment.couponAddress,
        deployment.seedCouponDeployedBlock,
        deployment.seedCouponDeployedTxHash,
      ],
    );

    for (const codeId of seedCodeIds) {
      await client.query(
        `INSERT INTO coupon_code
           (id, coupon_type_id, code_hash, code_ref, state, holder_kind, holder_id, held_at)
         VALUES ($1, 'ct_seed01', $2, $3, 'HELD', 'MERCHANT', $4, now())
         ON CONFLICT (id) DO NOTHING`,
        [codeId, sha256Hex(`secret:${codeId}`), sha256Hex(codeId), merchantId],
      );
    }

    await client.query(
      `INSERT INTO point_type
         (id, merchant_id, name, name_normalized, symbol, decimals, status, live_at, business_model, lot_policy)
       VALUES ('pt_seed01', $1, 'Swagger Points', 'swagger points', 'SWG', 18, 'LIVE', now(), 2, 'FEFO_ONLY')
       ON CONFLICT (id) DO NOTHING`,
      [merchantId],
    );
    await client.query(
      `INSERT INTO point_type_chain
         (point_type_id, contract_address, deployed_block, deployed_tx_hash,
          business_model, lot_policy, configured_block, configured_tx_hash)
       VALUES ('pt_seed01', '0xe7f1725e7734ce288f8367e1bb143e90bb3f0512', 1, $1, 2, 'FEFO_ONLY', 2, $2)
       ON CONFLICT (point_type_id) DO NOTHING`,
      [sha256Hex('deploy:pt_seed01'), sha256Hex('cfg:pt_seed01')],
    );

    await client.query(
      `INSERT INTO marketplace_projection_checkpoint (chain_id, marketplace_address, indexed_block)
       VALUES ($1, $2, $3)
       ON CONFLICT (chain_id, marketplace_address) DO NOTHING`,
      [
        String(deployment.chainId),
        deployment.marketplaceAddress,
        String(deployment.indexerStartBlock),
      ],
    );

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

async function main() {
  console.log('[sandbox-bootstrap] Waiting for PostgreSQL and chain RPC...');
  await waitForPostgres();

  const staticNet = Network.from({
    name: 'reward-local-sandbox',
    chainId: Number(expectedChainId),
  });
  const provider = new JsonRpcProvider(rpcUrl, staticNet, {
    staticNetwork: staticNet,
    batchMaxCount: 1,
    cacheTimeout: -1,
  });
  try {
    await waitForChain(provider);
    if (!splitBackend) {
      console.log('[sandbox-bootstrap] Running TypeORM migrations...');
      await runMigrations();
    }

    const deployment = await ensureContractsDeployed(provider);
    console.log('[sandbox-bootstrap] Seeding demo accounts and chain state...');
    await seedDatabase(provider, deployment);

    const chainId = `CHAIN_ID=${deployment.chainId}`;
    const worker = [
      `COUPON_CONTRACT_ADDRESS=${deployment.couponAddress}`,
      `COUPON_CONTRACT_RUNTIME_HASH=${deployment.couponRuntimeHash}`,
      `COUPON_WORKER_LOCAL_PRIVATE_KEY=${ownerKey}`,
    ];
    const indexer = [
      `INDEXER_CONTRACT_ADDRESS=${deployment.couponAddress}`,
      `INDEXER_CONTRACT_ABI=Coupon`,
      `INDEXER_START_BLOCK=${deployment.indexerStartBlock}`,
      `INDEXER_START_BLOCK_HASH=${deployment.indexerStartBlockHash}`,
    ];
    if (splitBackend) {
      writeFileSync('/worker/worker.env', [chainId, ...worker, ''].join('\n'), {
        mode: 0o600,
      });
      writeFileSync(
        join(dataDir, 'indexer.env'),
        [chainId, ...indexer, ''].join('\n'),
        { mode: 0o600 },
      );
    } else {
      const envLines = [
        chainId,
        ...worker,
        `MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY=${ownerKey}`,
        `MARKETPLACE_CONTRACT_ADDRESS=${deployment.marketplaceAddress}`,
        `THB_CONTRACT_ADDRESS=${deployment.thbAddress}`,
        `VAULT_CONTRACT_ADDRESS=${deployment.vaultAddress}`,
        ...indexer,
      ];
      writeFileSync(envOutputFile, `${envLines.join('\n')}\n`, { mode: 0o600 });
    }
    console.log('[sandbox-bootstrap] Bootstrap complete.');
  } finally {
    provider.destroy();
  }
}

main().catch((error) => {
  console.error('[sandbox-bootstrap] Fatal error:', error);
  process.exitCode = 1;
});
