import { INestApplication, INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Contract, ContractFactory, JsonRpcProvider, Wallet } from 'ethers';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { Pool } from 'pg';
import * as request from 'supertest';
import { AppModule } from '../../api/src/app.module';
import {
  TOKEN_SIGNER,
  TokenSignerPort,
} from '../../api/src/auth/application/ports/token-signer.port';
import { Argon2PasswordHasher } from '../../api/src/auth/infrastructure/hashing/argon2-password-hasher';
import { FinalityService } from '../../indexer/src/finality/finality.service';
import { ChainReader } from '../../indexer/src/reader/chain-reader';
import { IndexerLease } from '../../indexer/src/reader/lease';
import { ReaderService } from '../../indexer/src/reader/reader.service';
import { indexerSettings } from '../../indexer/src/reader/settings';
import { postgresTransaction } from '../src/infrastructure/postgres-transaction';
import { ListingCreateCoordinator } from '../src/listings/listing-create-coordinator';
import { connectMarketplaceChain } from '../src/listings/marketplace-chain';
import {
  listingCreateKind,
  prepareListingCreate,
} from '../src/listings/prepare-listing-create.handler';
import {
  listingDeleteKind,
  prepareListingDelete,
} from '../src/listings/prepare-listing-delete.handler';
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
  'BE-0706 Full Journey (CreateListing -> On-Chain List -> DelistListing -> On-Chain Delist)',
  () => {
    it('completes Create -> List -> Delist -> Re-list, Platform Admin Delist, and Buyer Race Revert on Hardhat + PostgreSQL', async () => {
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

        await pool.query(
          `INSERT INTO finality_config (id, depth_blocks, effective_from, note)
             VALUES ('fin_be0706_test', 2, clock_timestamp(), '2-block test finality')`,
        );

        const deployer = await provider.getSigner(0);
        const merchantWallet = Wallet.createRandom().connect(provider);
        const customerWallet = Wallet.createRandom().connect(provider);
        const buyerWallet = Wallet.createRandom().connect(provider);

        for (const w of [merchantWallet, customerWallet, buyerWallet]) {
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
          if (!deployTx) throw new Error(`Missing deploy tx for ${name}`);
          const receipt = await deployTx.wait();
          if (!receipt) throw new Error(`Missing deploy receipt for ${name}`);
          const address = (await contractInstance.getAddress()).toLowerCase();
          return {
            contract: new Contract(address, art.abi, deployer),
            address,
            receipt,
          };
        };

        const thb = await deploy('THB', ['Thai Baht', 'THB', 18]);
        const pointToken = await deploy('THB', ['Journey Points', 'JPT', 18]);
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
        for (const w of [merchantWallet, customerWallet, buyerWallet]) {
          await (await marketplace.contract.addToWhitelist(w.address)).wait();
        }

        // Fund buyer with THB so buyer can win a race on Journey 3
        await (
          await thb.contract.mint(buyerWallet.address, 1_000n * 10n ** 18n)
        ).wait();
        await (
          await (thb.contract.connect(buyerWallet) as Contract).approve(
            vault.address,
            1_000n * 10n ** 18n,
          )
        ).wait();

        const latestBlock = await provider.getBlock('latest');
        if (!latestBlock) throw new Error('Missing latest block');
        const startsAtSec = latestBlock.timestamp - 60;
        const expiresAtSec = latestBlock.timestamp + 86_400;
        const typeReceipt = await (
          await coupon.contract.createCouponType(
            'Spa Voucher 200',
            startsAtSec,
            expiresAtSec,
          )
        ).wait();
        if (!typeReceipt) throw new Error('Missing createCouponType receipt');

        await mintCoupons(coupon.contract, merchantWallet.address, 1n, 2n);
        await mintCoupons(coupon.contract, customerWallet.address, 1n, 2n);

        const chainId = String((await provider.getNetwork()).chainId);
        const password = 'correct-horse-battery-staple';
        const passwordHash = await new Argon2PasswordHasher().hash(password);

        await postgresTransaction(pool, async (db) => {
          await db.query(
            `INSERT INTO merchant (id, name, status, activated_at)
               VALUES ('mch_jrn', 'Journey Spa', 'ACTIVE', now())`,
          );
          await db.query(
            `INSERT INTO merchant_admin (id, merchant_id, email, email_normalized, password_hash, display_name)
               VALUES ('adm_jrn', 'mch_jrn', 'spa@shop.co.th', 'spa@shop.co.th', $1, 'Spa Admin')`,
            [passwordHash],
          );
          await db.query(
            `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id, status, live_at)
               VALUES ('wal_mch_jrn', $1, 'local/mch-jrn', 'MERCHANT', 'mch_jrn', 'LIVE', now())`,
            [merchantWallet.address.toLowerCase()],
          );
          await db.query(
            `INSERT INTO platform_admin (id, username, password_hash)
               VALUES ('plat_jrn', 'ops-admin', $1)`,
            [passwordHash],
          );

          await db.query(
            `INSERT INTO otp_challenge (id, phone_e164, code_hash, pepper_ref, status, expires_at, verified_at)
               VALUES ('otp_jrn', '+66800001111', $1, 'kms://pepper', 'VERIFIED', now() + interval '5 minutes', now())`,
            [sha256Hex('otp_jrn')],
          );
          await db.query(
            `INSERT INTO customer (id, phone_e164, tel_hash, verified_challenge_id, phone_verified_at, status)
               VALUES ('cus_jrn', '+66800001111', $1, 'otp_jrn', now(), 'ACTIVE')`,
            [createHash('sha256').update('+66800001111').digest()],
          );
          await db.query(
            `UPDATE otp_challenge SET status = 'CONSUMED', consumed_at = now() WHERE id = 'otp_jrn'`,
          );
          await db.query(
            `INSERT INTO wallet (id, address, key_ref, owner_kind, owner_id, status, live_at)
               VALUES ('wal_cus_jrn', $1, 'local/cus-jrn', 'CUSTOMER', 'cus_jrn', 'LIVE', now())`,
            [customerWallet.address.toLowerCase()],
          );

          await db.query(
            `INSERT INTO coupon_type
                 (id, merchant_id, name, name_normalized, face_value, total_supply, status, starts_at, expires_at, live_at)
               VALUES ('ct_spa', 'mch_jrn', 'Spa Voucher 200', 'spa voucher 200', '200000000000000000000', 50, 'LIVE',
                       to_timestamp($1), to_timestamp($2), now())`,
            [startsAtSec, expiresAtSec],
          );
          await db.query(
            `INSERT INTO coupon_type_chain
                 (coupon_type_id, contract_address, chain_type_id, deployed_block, deployed_tx_hash)
               VALUES ('ct_spa', $1, '1', $2, $3)`,
            [
              coupon.address,
              typeReceipt.blockNumber,
              typeReceipt.hash.toLowerCase(),
            ],
          );

          for (const [prefix, kind, ownerId] of [
            ['cc_spa_m', 'MERCHANT', 'mch_jrn'],
            ['cc_spa_c', 'CUSTOMER', 'cus_jrn'],
          ] as const) {
            for (let i = 1; i <= 2; i++) {
              const id = `${prefix}_${i}`;
              await db.query(
                `INSERT INTO coupon_code (id, coupon_type_id, code_hash, code_ref, state, holder_kind, holder_id, held_at)
                   VALUES ($1, 'ct_spa', $2, $3, 'HELD', $4, $5, now())`,
                [id, sha256Hex(`h:${id}`), sha256Hex(id), kind, ownerId],
              );
            }
          }

          await db.query(
            `INSERT INTO point_type
                 (id, merchant_id, name, name_normalized, symbol, decimals, status, live_at, business_model, lot_policy)
               VALUES ('pt_jrn', 'mch_jrn', 'Journey Points', 'journey points', 'JPT', 18, 'LIVE', now(), 2, 'FEFO_ONLY')`,
          );
          await db.query(
            `INSERT INTO point_type_chain
                 (point_type_id, contract_address, deployed_block, deployed_tx_hash,
                  business_model, lot_policy, configured_block, configured_tx_hash)
               VALUES ('pt_jrn', $1, $2, $3, 2, 'FEFO_ONLY', $2, $3)`,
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

        const tokenSigner = api.get<TokenSignerPort>(TOKEN_SIGNER);
        await pool.query(
          `INSERT INTO auth_session (id, family_id, subject_kind, customer_id, refresh_token_hash, created_at, expires_at)
             VALUES ('ses_cus_jrn', 'fam_cus_jrn', 'CUSTOMER', 'cus_jrn', $1, now(), now() + interval '1 day')`,
          [sha256Hex('rt:cus_jrn')],
        );
        const customerToken = await tokenSigner.sign(
          { kind: 'CUSTOMER', id: 'cus_jrn' },
          'ses_cus_jrn',
          3600,
        );

        const merchantLogin = await http
          .post('/api/v1/auth/login')
          .send({ email: 'spa@shop.co.th', password })
          .expect(200);
        const adminLogin = await http
          .post('/api/v1/auth/platform/login')
          .send({ username: 'ops-admin', password })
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
            'local/mch-jrn': merchantWallet.privateKey,
            'local/cus-jrn': customerWallet.privateKey,
          }),
        };

        chain = await connectMarketplaceChain(workerEnv);
        coordinator = new ListingCreateCoordinator(databaseUrl, chain, {
          closeChainOnShutdown: false,
        });
        worker = await NestFactory.createApplicationContext(
          WorkerModule.register(
            new Map([
              [listingCreateKind, prepareListingCreate(chain)],
              [listingDeleteKind, prepareListingDelete(chain)],
            ]),
            workerEnv,
          ),
          { logger: false },
        );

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

        const waitStepSigned = async (opId: string, stepIndex: number) => {
          const deadline = Date.now() + 8_000;
          while (Date.now() < deadline) {
            const { rows } = await pool.query(
              `SELECT raw_tx, tx_hash FROM operation_step
                  WHERE operation_id = $1 AND step_index = $2 AND raw_tx IS NOT NULL`,
              [opId, stepIndex],
            );
            if (rows[0]) return rows[0];
            await wait(50);
          }
          throw new Error(`Timed out waiting for step ${stepIndex} signature`);
        };

        const activeCoordinator = coordinator;
        const driveListingCreateToActive = async (opId: string) => {
          await waitStepSigned(opId, 1);
          expect(await activeCoordinator.tick()).toBe(true);
          await indexer.pollOnce();
          await provider.send('evm_mine', []);
          await provider.send('evm_mine', []);
          await indexer.pollOnce();
          expect(await activeCoordinator.tick()).toBe(true);
          expect(await activeCoordinator.tick()).toBe(true);
          await indexer.pollOnce();
          await provider.send('evm_mine', []);
          await provider.send('evm_mine', []);
          await indexer.pollOnce();
        };

        // =====================================================================
        // Journey 1: Merchant Create -> Active -> Delist (with shallow reorg) -> Re-list
        // =====================================================================
        const create1 = await http
          .post('/api/v1/listings')
          .set('Authorization', `Bearer ${merchantLogin.body.accessToken}`)
          .set('Idempotency-Key', randomUUID())
          .send({
            couponTypeId: 'ct_spa',
            unitPrice: '100000000000000000000',
            quantity: 2,
          })
          .expect(202);
        const listing1Id: string = create1.body.listingId;
        const create1OpId: string = create1.body.operationId;

        await driveListingCreateToActive(create1OpId);
        expect(
          await coupon.contract.balanceOf(merchantWallet.address, 1n),
        ).toBe(0n);
        expect(await coupon.contract.balanceOf(marketplace.address, 1n)).toBe(
          2n,
        );

        // Delist listing 1 + verify idempotent replay
        const delistKey1 = randomUUID();
        const delist1 = await http
          .delete(`/api/v1/listings/${listing1Id}`)
          .set('Authorization', `Bearer ${merchantLogin.body.accessToken}`)
          .set('Idempotency-Key', delistKey1)
          .expect(202);
        const delist1OpId: string = delist1.body.operationId;
        expect(delist1.body).toEqual({
          listingId: listing1Id,
          status: 'ACTIVE',
          operationId: delist1OpId,
          stepCount: 1,
        });

        const delist1Replay = await http
          .delete(`/api/v1/listings/${listing1Id}`)
          .set('Authorization', `Bearer ${merchantLogin.body.accessToken}`)
          .set('Idempotency-Key', delistKey1)
          .expect(202);
        expect(delist1Replay.body).toEqual(delist1.body);

        await waitStepSigned(delist1OpId, 1);
        const snapshotBeforeDelist = await provider.send('evm_snapshot', []);

        expect(await coordinator.tick()).toBe(true); // broadcast delistCoupon(1)
        await indexer.pollOnce(); // CONFIRMED, not finalized yet

        const preFinalDelist = await pool.query(
          `SELECT o.status AS op_status, l.status AS listing_status,
                    (SELECT count(*)::int FROM reservation r WHERE r.operation_id = $2 AND r.released_at IS NULL) AS open_reservations
               FROM operation o JOIN listing l ON l.id = o.subject_id
              WHERE o.id = $1`,
          [delist1OpId, create1OpId],
        );
        expect(preFinalDelist.rows[0]).toEqual({
          op_status: 'CONFIRMED',
          listing_status: 'ACTIVE',
          open_reservations: 3, // Still held until finality!
        });

        // Shallow reorg before finality -> ORPHANED -> Coordinator re-broadcasts -> Finalized!
        await provider.send('evm_revert', [snapshotBeforeDelist]);
        await provider.send('evm_mine', []);
        await indexer.pollOnce();
        expect(await coordinator.tick()).toBe(true);
        await indexer.pollOnce();
        await provider.send('evm_mine', []);
        await provider.send('evm_mine', []);
        await indexer.pollOnce();
        await indexer.pollOnce(); // advance catalog projection checkpoint too

        const postDelist1 = await pool.query(
          `SELECT o.status AS op_status,
                    l.status AS listing_status,
                    (l.closed_at IS NOT NULL AND l.closed_at >= l.active_at) AS valid_closed_at,
                    lc.close_reason,
                    lc.closed_block IS NOT NULL AS has_closed_block,
                    (SELECT count(*)::int FROM reservation r WHERE r.operation_id = $2 AND r.released_at IS NULL) AS open_reservations,
                    (SELECT count(*)::int FROM coupon_code cc WHERE cc.id IN ('cc_spa_m_1', 'cc_spa_m_2') AND cc.state = 'HELD' AND cc.holder_id = 'mch_jrn') AS held_codes
               FROM operation o
               JOIN listing l ON l.id = o.subject_id
               JOIN listing_chain lc ON lc.listing_id = l.id
              WHERE o.id = $1`,
          [delist1OpId, create1OpId],
        );
        expect(postDelist1.rows[0]).toEqual({
          op_status: 'FINALIZED',
          listing_status: 'DELISTED',
          valid_closed_at: true,
          close_reason: 'CANCELLED',
          has_closed_block: true,
          open_reservations: 0,
          held_codes: 2,
        });

        // Coupons returned to merchant on-chain and removed from active catalog
        expect(
          await coupon.contract.balanceOf(merchantWallet.address, 1n),
        ).toBe(2n);
        expect(await coupon.contract.balanceOf(marketplace.address, 1n)).toBe(
          0n,
        );
        const catalogAfterDelist = await http
          .get(
            `/api/v1/marketplaces/${chainId}/${marketplace.address}/listings`,
          )
          .expect(200);
        expect(catalogAfterDelist.body.items).toEqual([]);

        // Re-list the exact same 2 coupon codes!
        const relist = await http
          .post('/api/v1/listings')
          .set('Authorization', `Bearer ${merchantLogin.body.accessToken}`)
          .set('Idempotency-Key', randomUUID())
          .send({
            couponTypeId: 'ct_spa',
            unitPrice: '120000000000000000000',
            quantity: 2,
          })
          .expect(202);
        const relistId: string = relist.body.listingId;
        const relistCreateOpId: string = relist.body.operationId;
        await driveListingCreateToActive(relistCreateOpId);

        // =====================================================================
        // Journey 2: PLATFORM_ADMIN delists Customer's ACTIVE POINT listing (T7)
        // =====================================================================
        const cusCreate = await http
          .post('/api/v1/listings')
          .set('Authorization', `Bearer ${customerToken}`)
          .set('Idempotency-Key', randomUUID())
          .send({
            couponTypeId: 'ct_spa',
            unitPrice: '50000000000000000000',
            quantity: 2,
            pointTypeId: 'pt_jrn',
          })
          .expect(202);
        const cusListingId: string = cusCreate.body.listingId;
        await driveListingCreateToActive(cusCreate.body.operationId);

        const adminDelist = await http
          .delete(`/api/v1/listings/${cusListingId}`)
          .set('Authorization', `Bearer ${adminLogin.body.accessToken}`)
          .set('Idempotency-Key', randomUUID())
          .expect(202);
        const adminDelistOpId: string = adminDelist.body.operationId;

        await waitStepSigned(adminDelistOpId, 1);
        expect(await coordinator.tick()).toBe(true);
        await indexer.pollOnce();
        await provider.send('evm_mine', []);
        await provider.send('evm_mine', []);
        await indexer.pollOnce();

        const adminDelistFinal = await pool.query(
          `SELECT o.status AS op_status, o.actor_scope, l.status AS listing_status,
                    (SELECT e.actor FROM operation_event e WHERE e.operation_id = o.id AND e.seq = 1) AS first_actor
               FROM operation o JOIN listing l ON l.id = o.subject_id
              WHERE o.id = $1`,
          [adminDelistOpId],
        );
        expect(adminDelistFinal.rows[0]).toEqual({
          op_status: 'FINALIZED',
          actor_scope: 'admin:plat_jrn',
          listing_status: 'DELISTED',
          first_actor: 'PLATFORM_ADMIN',
        });
        expect(
          await coupon.contract.balanceOf(customerWallet.address, 1n),
        ).toBe(2n);

        // =====================================================================
        // Journey 3: Buyer wins race on-chain before delistCoupon executes (T27)
        // =====================================================================
        const raceDelist = await http
          .delete(`/api/v1/listings/${relistId}`)
          .set('Authorization', `Bearer ${merchantLogin.body.accessToken}`)
          .set('Idempotency-Key', randomUUID())
          .expect(202);
        const raceDelistOpId: string = raceDelist.body.operationId;

        // Wait until Worker signs delistCoupon(2) while listing 2 is still active on-chain
        const raceStep = await waitStepSigned(raceDelistOpId, 1);

        // Buyer purchases all 2 coupons from listing 2 on-chain first!
        await (
          await (
            marketplace.contract.connect(buyerWallet) as Contract
          ).buyCoupon(2n, 2n)
        ).wait();
        expect(await coupon.contract.balanceOf(buyerWallet.address, 1n)).toBe(
          2n,
        );
        // Buyer's 240 THB is now locked in Vault escrow!
        expect(await thb.contract.balanceOf(vault.address)).toBe(
          240n * 10n ** 18n,
        );

        // Mine the signed delistCoupon(2) into a block with automine disabled so Hardhat records receipt.status = 0
        await provider.send('evm_setAutomine', [false]);
        try {
          await provider.send('eth_sendRawTransaction', [
            '0x' + Buffer.from(raceStep.raw_tx).toString('hex'),
          ]);
          await provider.send('evm_mine', []);
        } finally {
          await provider.send('evm_setAutomine', [true]);
        }

        // Coordinator sees alreadyAccepted(tx_hash) and commits SUBMITTED
        expect(await coordinator.tick()).toBe(true);
        await indexer.pollOnce();
        await provider.send('evm_mine', []);
        await provider.send('evm_mine', []);
        await indexer.pollOnce();

        // Delist operation ends CHAIN_REVERTED without releasing reservations or touching Vault THB escrow!
        const raceResult = await pool.query(
          `SELECT o.status AS delist_op_status,
                    l.status AS listing_status,
                    (SELECT count(*)::int FROM reservation r WHERE r.operation_id = $2 AND r.released_at IS NULL) AS open_reservations
               FROM operation o JOIN listing l ON l.id = o.subject_id
              WHERE o.id = $1`,
          [raceDelistOpId, relistCreateOpId],
        );
        expect(raceResult.rows[0]).toEqual({
          delist_op_status: 'CHAIN_REVERTED',
          listing_status: 'ACTIVE',
          open_reservations: 3,
        });
        expect(await thb.contract.balanceOf(vault.address)).toBe(
          240n * 10n ** 18n,
        );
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
    }, 120_000);
  },
);
