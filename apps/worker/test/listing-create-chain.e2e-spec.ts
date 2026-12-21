import { INestApplication, INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  Contract,
  ContractFactory,
  getBytes,
  JsonRpcProvider,
  keccak256,
  Transaction,
  Wallet,
} from 'ethers';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool } from 'pg';
import * as request from 'supertest';
import { AppModule } from '../../api/src/app.module';
import { Argon2PasswordHasher } from '../../api/src/auth/infrastructure/hashing/argon2-password-hasher';
import {
  TOKEN_SIGNER,
  TokenSignerPort,
} from '../../api/src/auth/application/ports/token-signer.port';
import { FinalityService } from '../../indexer/src/finality/finality.service';
import { ChainReader } from '../../indexer/src/reader/chain-reader';
import { IndexerLease } from '../../indexer/src/reader/lease';
import { ReaderService } from '../../indexer/src/reader/reader.service';
import { indexerSettings } from '../../indexer/src/reader/settings';
import { replayProjections } from '../../indexer/src/replay/replay.service';
import { ListingCreateCoordinator } from '../src/listings/listing-create-coordinator';
import { connectMarketplaceChain } from '../src/listings/marketplace-chain';
import {
  listingCreateKind,
  prepareListingCreate,
} from '../src/listings/prepare-listing-create.handler';
import { postgresTransaction } from '../src/infrastructure/postgres-transaction';
import { WorkerModule } from '../src/worker.module';

const rpcUrl = process.env.TEST_MARKETPLACE_RPC_URL;
const databaseUrl = process.env.TEST_POSTGRES_URL;
const artifactsRoot =
  process.env.TEST_MARKETPLACE_ARTIFACTS ??
  resolve(__dirname, '../../../sandbox/contracts');
const chainSuite = rpcUrl && databaseUrl ? describe : describe.skip;

function sha256Hex(value: string): string {
  return '0x' + createHash('sha256').update(value, 'utf8').digest('hex');
}

function loadContractArtifact(name: string): {
  abi: readonly Record<string, unknown>[];
  bytecode: string;
} {
  const flatPath = join(artifactsRoot, `${name}.json`);
  const nestedPath = join(
    artifactsRoot,
    'contracts',
    `${name}.sol`,
    `${name}.json`,
  );
  const chosen = existsSync(flatPath) ? flatPath : nestedPath;
  return JSON.parse(readFileSync(chosen, 'utf8'));
}

async function mintCoupons(
  coupon: Contract,
  to: string,
  typeId: bigint,
  amount: bigint,
): Promise<void> {
  const mintFn = coupon.interface.getFunction('mint');
  if (mintFn && mintFn.inputs.length === 4) {
    const refs = Array.from({ length: Number(amount) }, (_, idx) =>
      sha256Hex(`ref:${to}:${typeId}:${idx}`),
    );
    await (await coupon.mint(to, typeId, amount, refs)).wait();
    return;
  }
  await (await coupon.mint(to, typeId, amount)).wait();
}

chainSuite(
  'BE-0703 Listing Create Worker + Indexer on Hardhat and PostgreSQL',
  () => {
    it('executes THB and POINT listings end-to-end, recovers timeout + shallow reorg, and releases reservations on revert', async () => {
      if (!rpcUrl || !databaseUrl) {
        throw new Error('Set TEST_MARKETPLACE_RPC_URL and TEST_POSTGRES_URL.');
      }
      const parsedRpc = new URL(rpcUrl);
      if (
        parsedRpc.protocol !== 'http:' ||
        parsedRpc.hostname !== '127.0.0.1'
      ) {
        throw new Error('Use a disposable Hardhat node on 127.0.0.1.');
      }
      if (process.env.DATABASE_URL !== databaseUrl) {
        throw new Error('DATABASE_URL must match TEST_POSTGRES_URL.');
      }

      const provider = new JsonRpcProvider(rpcUrl, undefined, {
        cacheTimeout: -1,
      });
      const pool = new Pool({ connectionString: databaseUrl });
      let api: INestApplication | undefined;
      let worker: INestApplicationContext | undefined;
      let coordinator: ListingCreateCoordinator | undefined;
      let lease: IndexerLease | undefined;
      let chain:
        | Awaited<ReturnType<typeof connectMarketplaceChain>>
        | undefined;

      try {
        await provider.send('hardhat_metadata', []);
        const [{ fresh }] = (
          await pool.query<{ fresh: boolean }>(
            'SELECT NOT EXISTS (SELECT 1 FROM indexer_cursor) AND NOT EXISTS (SELECT 1 FROM operation) AS fresh',
          )
        ).rows;
        if (!fresh) {
          throw new Error('Use a fresh migrated PostgreSQL test database.');
        }

        // Fast 2-block finality policy (newer than migration 0024's fin_v1) so we exercise CONFIRMED -> FINALIZED + shallow reorgs.
        await pool.query(
          `INSERT INTO finality_config (id, depth_blocks, effective_from, note)
           VALUES ('fin_be0703_test', 2, clock_timestamp(), '2-block test finality')`,
        );

        const deployer = await provider.getSigner(0);
        const merchantWallet = Wallet.createRandom().connect(provider);
        const customerWallet = Wallet.createRandom().connect(provider);
        const revertSellerWallet = Wallet.createRandom().connect(provider);

        for (const w of [merchantWallet, customerWallet, revertSellerWallet]) {
          await (
            await deployer.sendTransaction({
              to: w.address,
              value: 10n ** 18n,
            })
          ).wait();
        }

        const deploy = async (name: string, args: readonly unknown[]) => {
          const art = loadContractArtifact(name);
          const contractInstance = await new ContractFactory(
            art.abi,
            art.bytecode,
            deployer,
          ).deploy(...args);
          const deployTx = contractInstance.deploymentTransaction();
          if (!deployTx) {
            throw new Error(`Missing deployment tx for ${name}`);
          }
          const receipt = await deployTx.wait();
          if (!receipt) {
            throw new Error(`Missing deployment receipt for ${name}`);
          }
          const address = (await contractInstance.getAddress()).toLowerCase();
          return {
            contract: new Contract(address, art.abi, deployer),
            address,
            receipt,
          };
        };

        const thb = await deploy('THB', ['Thai Baht', 'THB', 18]);
        const pointToken = await deploy('THB', ['Reward Points', 'RWP', 18]);
        const coupon = await deploy('Coupon', ['Marketplace Coupons', 'MPC']);
        const vault = await deploy('Vault', [thb.address]);
        const marketplace = await deploy('Marketplace', [
          thb.address,
          coupon.address,
          vault.address,
        ]);

        await (await vault.contract.setMarketplace(marketplace.address)).wait();
        await (
          await coupon.contract.setMarketplace(marketplace.address)
        ).wait();
        await (
          await marketplace.contract.addToWhitelist(merchantWallet.address)
        ).wait();
        await (
          await marketplace.contract.addToWhitelist(customerWallet.address)
        ).wait();
        await (
          await marketplace.contract.addToWhitelist(revertSellerWallet.address)
        ).wait();

        const latestBlock = await provider.getBlock('latest');
        if (!latestBlock) {
          throw new Error('Could not read latest Hardhat block');
        }
        const startsAtSec = latestBlock.timestamp - 60;
        const expiresAtSec = latestBlock.timestamp + 86_400;
        const typeReceipt = await (
          await coupon.contract.createCouponType(
            'Coffee 100 THB',
            startsAtSec,
            expiresAtSec,
          )
        ).wait();
        if (!typeReceipt) {
          throw new Error('Missing createCouponType receipt');
        }
        const chainTypeId = 1n;

        await mintCoupons(
          coupon.contract,
          merchantWallet.address,
          chainTypeId,
          4n,
        );
        await mintCoupons(
          coupon.contract,
          customerWallet.address,
          chainTypeId,
          2n,
        );
        await mintCoupons(
          coupon.contract,
          revertSellerWallet.address,
          chainTypeId,
          2n,
        );

        const chainId = String((await provider.getNetwork()).chainId);
        const password = 'correct-horse-battery-staple';
        const passwordHash = await new Argon2PasswordHasher().hash(password);

        // Seed merchant 1 (THB seller), merchant 2 (revert seller), customer (POINT seller), coupon_type, point_type
        await postgresTransaction(pool, async (db) => {
          await db.query(
            `INSERT INTO merchant (id, name, status, activated_at) VALUES
               ('mch_thb_sel', 'THB Coffee Shop', 'ACTIVE', now()),
               ('mch_rev_sel', 'Revert Shop', 'ACTIVE', now())`,
          );
          await db.query(
            `INSERT INTO merchant_admin (id, merchant_id, email, email_normalized, password_hash, display_name) VALUES
               ('adm_thb_sel', 'mch_thb_sel', 'thb@shop.co.th', 'thb@shop.co.th', $1, 'THB Admin'),
               ('adm_rev_sel', 'mch_rev_sel', 'rev@shop.co.th', 'rev@shop.co.th', $1, 'Revert Admin')`,
            [passwordHash],
          );
          await db.query(
            `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id, status, live_at) VALUES
               ('wal_thb_sel', $1, 'local/mch-thb', 'MERCHANT', 'mch_thb_sel', 'LIVE', now()),
               ('wal_rev_sel', $2, 'local/mch-rev', 'MERCHANT', 'mch_rev_sel', 'LIVE', now())`,
            [
              merchantWallet.address.toLowerCase(),
              revertSellerWallet.address.toLowerCase(),
            ],
          );

          await db.query(
            `INSERT INTO otp_challenge (id, phone_e164, code_hash, pepper_ref, status, expires_at, verified_at)
             VALUES ('otp_cus_pt', '+66812345678', $1, 'kms://test/pepper', 'VERIFIED', now() + interval '5 minutes', now())`,
            [sha256Hex('otp:cus_pt')],
          );
          await db.query(
            `INSERT INTO customer (id, phone_e164, tel_hash, verified_challenge_id, phone_verified_at, status)
             VALUES ('cus_pt_sel', '+66812345678', $1, 'otp_cus_pt', now(), 'ACTIVE')`,
            [createHash('sha256').update('+66812345678').digest()],
          );
          await db.query(
            `UPDATE otp_challenge SET status = 'CONSUMED', consumed_at = now() WHERE id = 'otp_cus_pt'`,
          );
          await db.query(
            `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id, status, live_at)
             VALUES ('wal_cus_pt', $1, 'local/cus-pt', 'CUSTOMER', 'cus_pt_sel', 'LIVE', now())`,
            [customerWallet.address.toLowerCase()],
          );

          await db.query(
            `INSERT INTO coupon_type
               (id, merchant_id, name, name_normalized, face_value, total_supply, status, starts_at, expires_at, live_at)
             VALUES ('ct_coffee', 'mch_thb_sel', 'Coffee 100 THB', 'coffee 100 thb', '100000000000000000000', 100, 'LIVE',
                     to_timestamp($1), to_timestamp($2), now())`,
            [startsAtSec, expiresAtSec],
          );
          await db.query(
            `INSERT INTO coupon_type_chain
               (coupon_type_id, contract_address, chain_type_id, deployed_block, deployed_tx_hash)
             VALUES ('ct_coffee', $1, '1', $2, $3)`,
            [
              coupon.address,
              typeReceipt.blockNumber,
              typeReceipt.hash.toLowerCase(),
            ],
          );

          for (let i = 1; i <= 4; i++) {
            const id = `cc_mch_${i}`;
            await db.query(
              `INSERT INTO coupon_code (id, coupon_type_id, code_hash, code_ref, state, holder_kind, holder_id, held_at)
               VALUES ($1, 'ct_coffee', $2, $3, 'HELD', 'MERCHANT', 'mch_thb_sel', now())`,
              [id, sha256Hex(`hash:${id}`), sha256Hex(id)],
            );
          }
          for (let i = 1; i <= 2; i++) {
            const id = `cc_cus_${i}`;
            await db.query(
              `INSERT INTO coupon_code (id, coupon_type_id, code_hash, code_ref, state, holder_kind, holder_id, held_at)
               VALUES ($1, 'ct_coffee', $2, $3, 'HELD', 'CUSTOMER', 'cus_pt_sel', now())`,
              [id, sha256Hex(`hash:${id}`), sha256Hex(id)],
            );
          }
          for (let i = 1; i <= 2; i++) {
            const id = `cc_rev_${i}`;
            await db.query(
              `INSERT INTO coupon_code (id, coupon_type_id, code_hash, code_ref, state, holder_kind, holder_id, held_at)
               VALUES ($1, 'ct_coffee', $2, $3, 'HELD', 'MERCHANT', 'mch_rev_sel', now())`,
              [id, sha256Hex(`hash:${id}`), sha256Hex(id)],
            );
          }

          await db.query(
            `INSERT INTO point_type
               (id, merchant_id, name, name_normalized, symbol, decimals, status, live_at, business_model, lot_policy)
             VALUES ('pt_rwp', 'mch_thb_sel', 'Reward Points', 'reward points', 'RWP', 18, 'LIVE', now(), 2, 'FEFO_ONLY')`,
          );
          await db.query(
            `INSERT INTO point_type_chain
               (point_type_id, contract_address, deployed_block, deployed_tx_hash,
                business_model, lot_policy, configured_block, configured_tx_hash)
             VALUES ('pt_rwp', $1, $2, $3, 2, 'FEFO_ONLY', $2, $3)`,
            [
              pointToken.address,
              pointToken.receipt.blockNumber,
              pointToken.receipt.hash.toLowerCase(),
            ],
          );
        });

        api = await NestFactory.create(AppModule, {
          logger: false,
          abortOnError: false,
        });
        await api.listen(0, '127.0.0.1');
        const http = request(api.getHttpServer());

        // Mint a customer session + JWT directly via TOKEN_SIGNER
        const tokenSigner = api.get<TokenSignerPort>(TOKEN_SIGNER);
        await pool.query(
          `INSERT INTO auth_session
             (id, family_id, subject_kind, customer_id, refresh_token_hash, created_at, expires_at)
           VALUES ('ses_cus_pt', 'fam_cus_pt', 'CUSTOMER', 'cus_pt_sel', $1, now(), now() + interval '1 day')`,
          [sha256Hex('refresh:cus_pt_sel')],
        );
        const customerToken = await tokenSigner.sign(
          { kind: 'CUSTOMER', id: 'cus_pt_sel' },
          'ses_cus_pt',
          3600,
        );

        const merchantLogin = await http
          .post('/api/v1/auth/login')
          .send({ email: 'thb@shop.co.th', password })
          .expect(200);
        const revertLogin = await http
          .post('/api/v1/auth/login')
          .send({ email: 'rev@shop.co.th', password })
          .expect(200);

        const workerEnv: NodeJS.ProcessEnv = {
          APP_ENV: 'test',
          DATABASE_URL: databaseUrl,
          WORKER_LEASE_SECONDS: '5',
          RPC_URL: rpcUrl,
          CHAIN_ID: chainId,
          MARKETPLACE_CONTRACT_ADDRESS: marketplace.address,
          COUPON_CONTRACT_ADDRESS: coupon.address,
          THB_CONTRACT_ADDRESS: thb.address,
          MARKETPLACE_SELLER_LOCAL_KEYS: JSON.stringify({
            'local/mch-thb': merchantWallet.privateKey,
            'local/mch-rev': revertSellerWallet.privateKey,
            'local/cus-pt': customerWallet.privateKey,
          }),
        };

        chain = await connectMarketplaceChain(workerEnv);
        coordinator = new ListingCreateCoordinator(databaseUrl, chain, {
          closeChainOnShutdown: false,
        });

        const settings = indexerSettings({
          DATABASE_URL: databaseUrl,
          RPC_URL: rpcUrl,
          CHAIN_ID: chainId,
          INDEXER_CONTRACT_ADDRESS: marketplace.address,
          INDEXER_CONTRACT_ABI: 'Marketplace',
          INDEXER_MARKETPLACE_COUPON_ADDRESS: coupon.address,
          THB_CONTRACT_ADDRESS: thb.address,
          INDEXER_START_BLOCK: String(marketplace.receipt.blockNumber),
          INDEXER_START_BLOCK_HASH: marketplace.receipt.blockHash,
          INDEXER_BATCH_SIZE: '25',
        });
        lease = new IndexerLease(settings);
        const indexer = new ReaderService(
          new ChainReader(settings),
          lease,
          settings,
          new FinalityService(),
        );

        // =========================================================================
        // 1. THB Seller Listing + RPC Timeout Recovery + Shallow Reorg Recovery
        // =========================================================================
        const thbKey = randomUUID();
        const thbRes = await http
          .post('/api/v1/listings')
          .set('Authorization', `Bearer ${merchantLogin.body.accessToken}`)
          .set('Idempotency-Key', thbKey)
          .send({
            couponTypeId: 'ct_coffee',
            unitPrice: '80000000000000000000',
            quantity: 2,
          })
          .expect(202);
        const thbListingId: string = thbRes.body.listingId;
        const thbOpId: string = thbRes.body.operationId;

        // Replay same Idempotency-Key returns same listingId/operationId
        const thbReplay = await http
          .post('/api/v1/listings')
          .set('Authorization', `Bearer ${merchantLogin.body.accessToken}`)
          .set('Idempotency-Key', thbKey)
          .send({
            couponTypeId: 'ct_coffee',
            unitPrice: '80000000000000000000',
            quantity: 2,
          })
          .expect(202);
        expect(thbReplay.body.listingId).toBe(thbListingId);

        // Start Worker outbox processor ONLY first to capture signed Step 1 before broadcast
        worker = await NestFactory.createApplicationContext(
          WorkerModule.register(
            new Map([[listingCreateKind, prepareListingCreate(chain)]]),
            workerEnv,
          ),
          { logger: false },
        );

        const waitStepSigned = async (opId: string, stepIndex: number) => {
          const deadline = Date.now() + 8_000;
          while (Date.now() < deadline) {
            const { rows } = await pool.query(
              `SELECT raw_tx, tx_hash, nonce::text
                 FROM operation_step
                WHERE operation_id = $1 AND step_index = $2 AND raw_tx IS NOT NULL`,
              [opId, stepIndex],
            );
            if (rows[0]) return rows[0];
            await wait(50);
          }
          throw new Error(`Timed out waiting for step ${stepIndex} signature`);
        };

        const step1Signed = await waitStepSigned(thbOpId, 1);

        // Simulate worker crash after raw_tx reached the node, before SUBMITTED committed in DB
        await provider.broadcastTransaction(
          '0x' + Buffer.from(step1Signed.raw_tx).toString('hex'),
        );

        // Coordinator detects alreadyAccepted(tx_hash), skips duplicate send, and commits SUBMITTED
        expect(await coordinator.tick()).toBe(true);
        const step1AfterRetry = await pool.query(
          `SELECT status, tx_hash, nonce::text FROM operation_step WHERE operation_id = $1 AND step_index = 1`,
          [thbOpId],
        );
        expect(step1AfterRetry.rows[0]).toEqual({
          status: 'SUBMITTED',
          tx_hash: step1Signed.tx_hash,
          nonce: step1Signed.nonce,
        });

        // Poll Indexer before finality: Step 1 is CONFIRMED, Step 2 cannot run yet
        await indexer.pollOnce();
        expect(await coordinator.tick()).toBe(false);
        const midStates = await pool.query(
          `SELECT o.status AS op_status, l.status AS listing_status,
                  s1.status AS s1_status, s2.status AS s2_status
             FROM operation o
             JOIN listing l ON l.id = o.subject_id
             JOIN operation_step s1 ON s1.operation_id = o.id AND s1.step_index = 1
             JOIN operation_step s2 ON s2.operation_id = o.id AND s2.step_index = 2
            WHERE o.id = $1`,
          [thbOpId],
        );
        expect(midStates.rows[0]).toEqual({
          op_status: 'SUBMITTED',
          listing_status: 'PENDING',
          s1_status: 'CONFIRMED',
          s2_status: 'PENDING',
        });

        // Mine 2 blocks for finality of Step 1 -> Indexer finalizes Step 1
        await provider.send('evm_mine', []);
        await provider.send('evm_mine', []);
        await indexer.pollOnce();

        // Take EVM snapshot right before Step 2 is broadcast so we can test shallow reorg on Step 2!
        const snapshotBeforeStep2 = await provider.send('evm_snapshot', []);

        // Coordinator signs Step 2 and broadcasts Step 2
        expect(await coordinator.tick()).toBe(true); // sign Step 2
        const step2Signed = await waitStepSigned(thbOpId, 2);
        expect(await coordinator.tick()).toBe(true); // broadcast Step 2

        // Indexer confirms Step 2 (not finalized yet; listing is still PENDING!)
        await indexer.pollOnce();
        const preFinalityStep2 = await pool.query(
          `SELECT o.status AS op_status, l.status AS listing_status, s2.status AS s2_status
             FROM operation o
             JOIN listing l ON l.id = o.subject_id
             JOIN operation_step s2 ON s2.operation_id = o.id AND s2.step_index = 2
            WHERE o.id = $1`,
          [thbOpId],
        );
        expect(preFinalityStep2.rows[0]).toEqual({
          op_status: 'CONFIRMED',
          listing_status: 'PENDING',
          s2_status: 'CONFIRMED',
        });

        // Trigger shallow reorg wiping Step 2's block
        await provider.send('evm_revert', [snapshotBeforeStep2]);
        await provider.send('evm_mine', []);
        await indexer.pollOnce();

        const orphanedState = await pool.query(
          `SELECT o.status AS op_status, s1.status AS s1_status, s2.status AS s2_status
             FROM operation o
             JOIN operation_step s1 ON s1.operation_id = o.id AND s1.step_index = 1
             JOIN operation_step s2 ON s2.operation_id = o.id AND s2.step_index = 2
            WHERE o.id = $1`,
          [thbOpId],
        );
        expect(orphanedState.rows[0]).toEqual({
          op_status: 'ORPHANED',
          s1_status: 'FINALIZED',
          s2_status: 'ORPHANED',
        });

        // Coordinator re-broadcasts exact same Step 2 raw_tx (same hash & nonce!)
        expect(await coordinator.tick()).toBe(true);
        await indexer.pollOnce();
        await provider.send('evm_mine', []);
        await provider.send('evm_mine', []);
        await indexer.pollOnce();

        const finalizedThb = await pool.query(
          `SELECT o.status AS op_status,
                  l.status AS listing_status,
                  l.active_at IS NOT NULL AS has_active_at,
                  lc.chain_listing_id,
                  lc.contract_address,
                  s2.status AS s2_status,
                  s2.tx_hash,
                  (SELECT count(*)::int FROM reservation r WHERE r.operation_id = o.id AND r.released_at IS NULL) AS open_reservations
             FROM operation o
             JOIN listing l ON l.id = o.subject_id
             JOIN listing_chain lc ON lc.listing_id = l.id
             JOIN operation_step s2 ON s2.operation_id = o.id AND s2.step_index = 2
            WHERE o.id = $1`,
          [thbOpId],
        );
        expect(finalizedThb.rows[0]).toEqual({
          op_status: 'FINALIZED',
          listing_status: 'ACTIVE',
          has_active_at: true,
          chain_listing_id: '1',
          contract_address: marketplace.address,
          s2_status: 'FINALIZED',
          tx_hash: step2Signed.tx_hash,
          open_reservations: 3, // 2 COUPON_UNIT + 1 LISTING kept open while ACTIVE!
        });

        // Verify on-chain Marketplace state and Coupon escrow balance
        const onChainThbListing = await marketplace.contract.getListing(1n);
        expect(onChainThbListing[0].toLowerCase()).toBe(
          merchantWallet.address.toLowerCase(),
        );
        expect(onChainThbListing[1]).toBe(1n);
        expect(onChainThbListing[2]).toBe(2n);
        expect(onChainThbListing[3]).toBe(80000000000000000000n);
        expect(onChainThbListing[4].toLowerCase()).toBe(thb.address);
        expect(onChainThbListing[5]).toBe(true);
        expect(await coupon.contract.balanceOf(marketplace.address, 1n)).toBe(
          2n,
        );

        // Verify catalog projection endpoint also serves the finalized listing
        await indexer.pollOnce();
        const catalogRes = await http
          .get(
            `/api/v1/marketplaces/${chainId}/${marketplace.address}/listings`,
          )
          .expect(200);
        expect(catalogRes.body.total).toBe(1);
        expect(catalogRes.body.items[0]).toMatchObject({
          listingId: '1',
          amount: '2',
          pricePerUnit: '80000000000000000000',
          paymentToken: thb.address,
          active: true,
        });

        // Duplicate poll + range replay produce zero extra operation_events or chain_events
        const countsBeforeReplay = await pool.query(
          `SELECT (SELECT count(*)::int FROM chain_event WHERE orphaned_at IS NULL) AS ce_count,
                  (SELECT count(*)::int FROM operation_event WHERE operation_id = $1) AS oe_count`,
          [thbOpId],
        );
        await indexer.pollOnce();
        const client = await pool.connect();
        try {
          await replayProjections(client);
        } finally {
          client.release();
        }
        const countsAfterReplay = await pool.query(
          `SELECT (SELECT count(*)::int FROM chain_event WHERE orphaned_at IS NULL) AS ce_count,
                  (SELECT count(*)::int FROM operation_event WHERE operation_id = $1) AS oe_count`,
          [thbOpId],
        );
        expect(countsAfterReplay.rows[0]).toEqual(countsBeforeReplay.rows[0]);

        // =========================================================================
        // 2. Customer / Marketer Secondary POINT Listing
        // =========================================================================
        const ptRes = await http
          .post('/api/v1/listings')
          .set('Authorization', `Bearer ${customerToken}`)
          .set('Idempotency-Key', randomUUID())
          .send({
            couponTypeId: 'ct_coffee',
            unitPrice: '25000000000000000000',
            quantity: 2,
            pointTypeId: 'pt_rwp',
          })
          .expect(202);
        const ptOpId: string = ptRes.body.operationId;

        await waitStepSigned(ptOpId, 1);
        expect(await coordinator.tick()).toBe(true); // broadcast Step 1
        await indexer.pollOnce();
        await provider.send('evm_mine', []);
        await provider.send('evm_mine', []);
        await indexer.pollOnce(); // finalize Step 1

        expect(await coordinator.tick()).toBe(true); // sign Step 2
        expect(await coordinator.tick()).toBe(true); // broadcast Step 2
        await indexer.pollOnce();
        await provider.send('evm_mine', []);
        await provider.send('evm_mine', []);
        await indexer.pollOnce(); // finalize Step 2

        const finalizedPt = await pool.query(
          `SELECT o.status AS op_status, l.status AS listing_status, lc.chain_listing_id
             FROM operation o
             JOIN listing l ON l.id = o.subject_id
             JOIN listing_chain lc ON lc.listing_id = l.id
            WHERE o.id = $1`,
          [ptOpId],
        );
        expect(finalizedPt.rows[0]).toEqual({
          op_status: 'FINALIZED',
          listing_status: 'ACTIVE',
          chain_listing_id: '2',
        });

        const onChainPtListing = await marketplace.contract.getListing(2n);
        expect(onChainPtListing[0].toLowerCase()).toBe(
          customerWallet.address.toLowerCase(),
        );
        expect(onChainPtListing[4].toLowerCase()).toBe(pointToken.address);
        expect(onChainPtListing[5]).toBe(true);

        // =========================================================================
        // 3. On-Chain Revert -> CHAIN_REVERTED, listing FAILED, Reservations Released
        // =========================================================================
        const revRes = await http
          .post('/api/v1/listings')
          .set('Authorization', `Bearer ${revertLogin.body.accessToken}`)
          .set('Idempotency-Key', randomUUID())
          .send({
            couponTypeId: 'ct_coffee',
            unitPrice: '50000000000000000000',
            quantity: 2,
          })
          .expect(202);
        const revOpId: string = revRes.body.operationId;
        const revListingId: string = revRes.body.listingId;

        await waitStepSigned(revOpId, 1);
        expect(await coordinator.tick()).toBe(true); // broadcast Step 1
        await indexer.pollOnce();
        await provider.send('evm_mine', []);
        await provider.send('evm_mine', []);
        await indexer.pollOnce(); // finalize Step 1

        // Force an out-of-gas on-chain revert on Step 2 (valid calldata, mined with status = 0)
        const realSignList = chain.signListCoupon.bind(chain);
        const lowGasSpy = jest
          .spyOn(chain, 'signListCoupon')
          .mockImplementationOnce(async (params) => {
            const signed = await realSignList(params);
            const tx = Transaction.from(
              '0x' + Buffer.from(signed.raw).toString('hex'),
            );
            tx.gasLimit = 25_000n;
            tx.signature = revertSellerWallet.signingKey.sign(tx.unsignedHash);
            return {
              raw: getBytes(tx.serialized),
              hash: keccak256(tx.serialized),
            };
          });

        expect(await coordinator.tick()).toBe(true); // sign low-gas Step 2
        lowGasSpy.mockRestore();
        expect(await coordinator.tick()).toBe(true); // broadcast Step 2

        // Before finality depth: still SUBMITTED / PENDING and reservations still held
        await indexer.pollOnce();
        const preRevertFinality = await pool.query(
          `SELECT o.status AS op_status, l.status AS listing_status,
                  (SELECT count(*)::int FROM reservation r WHERE r.operation_id = o.id AND r.released_at IS NULL) AS open_reservations
             FROM operation o JOIN listing l ON l.id = o.subject_id
            WHERE o.id = $1`,
          [revOpId],
        );
        expect(preRevertFinality.rows[0]).toEqual({
          op_status: 'SUBMITTED',
          listing_status: 'PENDING',
          open_reservations: 3,
        });

        // Reach finality depth: step & op -> CHAIN_REVERTED, listing -> FAILED, all 3 reservations released!
        await provider.send('evm_mine', []);
        await provider.send('evm_mine', []);
        await indexer.pollOnce();

        const postRevertFinality = await pool.query(
          `SELECT o.status AS op_status,
                  l.status AS listing_status,
                  s2.status AS s2_status,
                  (SELECT count(*)::int FROM reservation r WHERE r.operation_id = o.id AND r.released_at IS NULL) AS open_reservations,
                  (SELECT count(*)::int FROM reservation r WHERE r.operation_id = o.id AND r.released_at IS NOT NULL) AS released_reservations
             FROM operation o
             JOIN listing l ON l.id = o.subject_id
             JOIN operation_step s2 ON s2.operation_id = o.id AND s2.step_index = 2
            WHERE o.id = $1`,
          [revOpId],
        );
        expect(postRevertFinality.rows[0]).toEqual({
          op_status: 'CHAIN_REVERTED',
          listing_status: 'FAILED',
          s2_status: 'CHAIN_REVERTED',
          open_reservations: 0,
          released_reservations: 3,
        });
        expect(revListingId).toBeDefined();

        // Re-list the exact same 2 coupon codes (`cc_rev_1`, `cc_rev_2`) now that reservations were released!
        const relistRes = await http
          .post('/api/v1/listings')
          .set('Authorization', `Bearer ${revertLogin.body.accessToken}`)
          .set('Idempotency-Key', randomUUID())
          .send({
            couponTypeId: 'ct_coffee',
            unitPrice: '55000000000000000000',
            quantity: 2,
          })
          .expect(202);
        const relistOpId: string = relistRes.body.operationId;

        await waitStepSigned(relistOpId, 1);
        expect(await coordinator.tick()).toBe(true);
        await indexer.pollOnce();
        await provider.send('evm_mine', []);
        await provider.send('evm_mine', []);
        await indexer.pollOnce();
        expect(await coordinator.tick()).toBe(true);
        expect(await coordinator.tick()).toBe(true);
        await indexer.pollOnce();
        await provider.send('evm_mine', []);
        await provider.send('evm_mine', []);
        await indexer.pollOnce();

        const relistFinal = await pool.query(
          `SELECT o.status AS op_status, l.status AS listing_status, lc.chain_listing_id
             FROM operation o
             JOIN listing l ON l.id = o.subject_id
             JOIN listing_chain lc ON lc.listing_id = l.id
            WHERE o.id = $1`,
          [relistOpId],
        );
        expect(relistFinal.rows[0]).toEqual({
          op_status: 'FINALIZED',
          listing_status: 'ACTIVE',
          chain_listing_id: '3',
        });
      } finally {
        await coordinator?.beforeApplicationShutdown();
        await coordinator?.onApplicationShutdown();
        await worker?.close();
        await lease?.onApplicationShutdown();
        chain?.close();
        await api?.close();
        await pool.end();
        provider.destroy();
      }
    }, 90_000);
  },
);
