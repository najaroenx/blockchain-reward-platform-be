# FEAT-01 Merchant Onboarding — Implementation Plan

สถานะปัจจุบัน: `presentation/` เป็น mock scaffolding (route/shape ตาม dev pack เท่านั้น) ยังไม่มี `domain`/`application`/`infrastructure` จริง เอกสารนี้คือแผน implement ของจริง แบ่งเป็น phase ให้เริ่มจากส่วนที่ไม่ติดเรื่อง chain/KMS ก่อน

อ้างอิง sequence ที่แกะจาก dev pack (`backoffice-dev-packs.html` → FEAT-01 → tab Sequence) และ contract จริงใน `../blockchain-coupon-marketplace-loyalty` (commit `a07b11b`)

## Discrepancy ที่ยืนยันแล้ว ต้อง resolve ก่อน Phase 2 (ตาม AGENTS.md)

1. **Signer ไม่ใช่ identity เดียวกัน** — sequence diagram ใช้คำว่า "signer" กลางๆ ทั้ง 2 on-chain step เหมือนเป็น wallet เดียว แต่ contract จริงคนละ signer:
   - `operation_step` 1 = `Marketplace.addToWhitelist(address)` — `onlyOwner` ต้องยิงจาก **platform owner wallet** (ไม่ใช่ wallet ที่สร้างให้ร้านใน step 5)
   - `operation_step` 2 = `Coupon.setApprovalForAll(marketplace, true)` — ต้องยิงจาก **wallet ของร้านเอง** (ตัวที่ KMS สร้างให้ตอน onboarding)
   - ผลคือ worker ต้องมี nonce/signer context 2 ชุด ไม่ใช่ `SELECT next_nonce FROM signer FOR UPDATE` ตัวเดียวตามที่ diagram implied
2. **Platform owner wallet bootstrap** — ยังไม่มีการกำหนดว่า platform owner wallet (ที่ต้องเป็น `owner()` ของ `Marketplace` contract) ถูกสร้าง/เก็บ key ที่ไหน (KMS คนละ key กับร้าน หรือ env-configured key) — ต้องตัดสินก่อน Phase 2 เริ่ม
3. **Wallet provisioning adapter** — ยังไม่เลือกว่า KMS adapter ตัวจริงหน้าตาเป็นแบบไหน (เทียบ Auth's `TokenSigner`: AWS KMS จริงตอน prod, local adapter ตอน dev/test) — Phase 1 เลี่ยงได้ด้วย port แต่ Phase 2 (sign จริง) ต้องมี adapter จริง

ไม่กระทบ Phase 1 เลย — Phase 1 เป็น DB-only transaction ทั้งหมดยกเว้นการขอ `{address, key_ref}` จาก wallet-provisioning port (mock ได้)

## Scope note — ขัดกับ plan เดิม (port legacy-python → apps/api)

Plan เดิม (`libs/config` ฯลฯ) fix scope ไว้ว่า**เฉพาะ `apps/api`** — `apps/worker`/`apps/indexer` ปล่อย scaffold เปล่า แต่ **Phase 2 ของ FEAT-01 (PROVISION) ตาม sequence เป็นงานของ worker + indexer โดยตรง** (claim outbox, sign/broadcast tx, watch chain logs) ซึ่งอยู่นอก scope เดิม

→ Phase 0–1 ในแผนนี้ทำใน `apps/api` ได้ตาม scope เดิมทุกอย่าง — **Phase 2 ต้องขยาย scope ไป `apps/worker`+`apps/indexer`** ต้องขอ confirm กับ user อีกครั้งตอนจะเริ่ม Phase 2 จริง (ไม่ใช่ตัดสินใจเองตอนนี้)

---

## Phase 0 — Decisions (ก่อนเขียนโค้ด Phase 2)

ไม่มีโค้ด เป็น checklist decision ที่ต้องปิดก่อนแตะ Phase 2:

- [ ] platform owner wallet เก็บ key ที่ไหน (KMS key แยกจาก per-merchant key / env) และใครเป็นคน provision ตอน deploy
- [ ] ยืนยัน scope ขยายไป `apps/worker` + `apps/indexer` กับ user
- [ ] เลือก adapter จริงของ wallet-provisioning (KMS) — รอได้จนกว่าจะเริ่ม Phase 2

---

## Phase 1 — ADMIT (synchronous, อยู่ใน `apps/api` ทั้งหมด, ไม่แตะ chain/KMS จริง)

เป้าหมาย: `POST /api/v1/merchants` ทำงานจริงจบใน 1 transaction ตามที่ sequence อธิบาย ยกเว้นการ broadcast เข้า chain (step นั้นอยู่ Phase 2)

### 1.1 Domain (`domain/`)
- `merchant.vo.ts` — `MerchantId`, `MerchantStatus` enum (`PENDING`/`ACTIVE`), invariant: สร้างได้แค่ด้วย `PENDING`
- `wallet.vo.ts` — `WalletAddress` (lowercase-normalized, เหมือน `eth-address.pipe.ts` ที่ listings ใช้)
- ห้าม import `@nestjs/*`/`typeorm` ตามกฎ dependency เดิม (ESLint `no-restricted-imports` ของ `*/domain/**`)

### 1.2 Application (`application/`)
- `ports/wallet-provisioner.port.ts` — `interface WalletProvisioner { createWallet(scopeKey: string): Promise<{address: string; keyRef: string}> }` (ไม่ระบุ KMS ในชื่อ ให้เป็น abstraction ทั่วไป เหมือน `TokenSigner` port ของ auth)
- `ports/merchant-repository.port.ts`, `ports/idempotency.port.ts` (ถ้ายังไม่มี reuse จาก `idempotency` module ที่ทำไว้แล้วแต่ยังไม่มี controller เรียก — **นี่คือ consumer จริงตัวแรก**)
- `dto/create-merchant-command.dto.ts`, `dto/create-merchant-result.dto.ts`
- `exceptions/`: `missing-idempotency-key.exception.ts` (400), `admin-email-conflict.exception.ts` (409 จาก `uq_admin_email`), `idempotency-fingerprint-mismatch.exception.ts` (409 replay-conflict)
- `onboard-merchant.use-case.ts` — orchestrate ตาม sequence step 2–21:
  1. normalize email (NFC → trim → lowercase)
  2. scope = `anon:sha256(email ที่ normalize แล้ว)`
  3. fingerprint = sha256(canonical DTO) (ไม่มี salt)
  4. argon2id hash password (ผ่าน `PasswordHasher` port — reuse ของ auth ได้เลยถ้า interface ตรงกัน)
  5. เรียก `WalletProvisioner.createWallet(scope)` → `{address, keyRef}`
  6. เปิด transaction เดียว insert ตามลำดับ: `idempotency_key` (ON CONFLICT DO NOTHING) → ถ้าชนแถวเดิม: เทียบ fingerprint → mismatch ขว้าง 409 / match คืน response เดิมที่เก็บไว้ (ไม่ insert ซ้ำอะไรเลย) → ถ้าแถวใหม่: `merchant` (PENDING) → `merchant_admin` (ดัก `uq_admin_email` violation → map เป็น 409) → `wallet` → `operation` (kind `MERCHANT_PROVISION`, PENDING) → `operation_step` **2 แถว PENDING** (`seq=1` whitelist, `seq=2` setApprovalForAll — ไม่มี `raw_tx`/`nonce` ตอนนี้) → `outbox` (`merchant.provision.v1`) → update idempotency response → commit
  7. คืน `{merchantId, wallet.address, provisioning.operationId}`

### 1.3 Infrastructure (`infrastructure/`)
- entities ใหม่ใน `libs/database/src/entities/`: `merchant.entity.ts`, `merchant-admin.entity.ts`, `wallet.entity.ts` (ถ้ายังไม่มี — เช็คของเดิมก่อนสร้างซ้ำ), `operation.entity.ts`/`operation-step.entity.ts` (ใช้ร่วมกับ FEAT-13 Operations ที่ mock ไว้แล้ว — ต้อง reconcile shape ให้ตรงกับที่ operations controller คืนจริง), `outbox.entity.ts`
- `sql-merchant-repository.ts` — implement `MerchantRepositoryPort` ด้วย TypeORM transaction ตาม step 1.2.6 ข้างบน ทั้งหมดในหนึ่ง `queryRunner` transaction
- `local-wallet-provisioner.ts` — fake adapter (gen keypair ในเครื่อง หรือ random address) implement `WalletProvisioner` — ใช้ตอน dev/test เท่านั้น ของจริง (KMS) รอ Phase 2/Phase 0 decision
- `wallet-provisioning.provider.ts` — useFactory เลือก adapter ตาม `ConfigService.environment` (pattern เดียวกับ auth's `token-signing.provider.ts`)

### 1.4 Presentation (`presentation/`)
- แก้ `merchants.controller.ts` ตัวเดิม (จาก mock) ให้เรียก `OnboardMerchantUseCase` จริง แทนการคืนค่า hardcode
- DTO เดิม (`create-merchant-request/response.dto.ts`) ตรวจว่า field ตรงกับที่ sequence ใช้จริง (`name`, `admin`) — ถ้า dev pack's API tab มี field อื่นเพิ่ม ต้องเทียบอีกรอบตอนเริ่ม phase นี้จริง (เอกสารอาจ outdated ตาม AGENTS.md)
- Header `Idempotency-Key` validation → ต้องมี middleware/guard หรือเช็คใน controller ก่อนเข้า use-case เลย (sequence บอก "ไม่มี header → 400 · ไม่สร้างให้เอง" คือ reject ก่อนแตะ DB อะไรทั้งนั้น)
- `GET /api/v1/merchants/:id` — เปลี่ยนจาก mock เป็นอ่าน repository จริง (`SELECT merchant` อย่างเดียว ไม่มี business logic เพิ่ม)

### Verify Phase 1
- unit: normalize-email edge case, fingerprint stable สำหรับ DTO เดียวกัน, use-case flow ด้วย fake ports ทั้งหมด (ตาม pattern auth phase 4 ของ plan เดิม)
- integration (Postgres จริง): `uq_admin_email` reject ที่ DB layer ไม่ใช่ app-level check, idempotency replay คืน response เดิมไม่ insert ซ้ำ, mismatch fingerprint → 409, ไม่มี header → 400 ก่อนแตะ DB เลย (ยืนยันด้วย mock repository ว่าไม่ถูกเรียก)
- e2e: `POST /api/v1/merchants` จบใน 1 request ได้ status/shape ตรง dev pack, `operation_step` มี 2 แถว PENDING ถูกสร้างแล้วรอ worker

---

## Phase 2 — PROVISION (async, ⚠️ ต้องขยาย scope ไป `apps/worker` + `apps/indexer` — confirm กับ user ก่อนเริ่ม)

ตาม sequence step 22–41:

### 2.1 Worker side
- claim `outbox` (`WHERE sent_at IS NULL FOR UPDATE SKIP LOCKED`)
- **signer context แยกตาม step** (ตาม discrepancy #1): step 1 ใช้ platform-owner signer, step 2 ใช้ merchant's wallet signer — ห้ามใช้ nonce sequence ร่วมกัน
- build raw_tx → sign (adapter จริงของ KMS ตาม Phase 0) → `UPDATE operation_step SET raw_tx, nonce` **commit ก่อน broadcast** (ตามที่ sequence ย้ำไว้ชัดว่าต้อง commit ก่อนยิง `eth_sendRawTransaction` เพื่อไม่ให้ nonce หลุดถ้า process ตายกลางทาง) → broadcast → `UPDATE step → SUBMITTED`
- step 2 (`setApprovalForAll`) เริ่มได้ **ต่อเมื่อ step 1 FINALIZED แล้วเท่านั้น** (sequential ไม่ parallel)

### 2.2 Indexer side
- poll `eth_getLogs fromBlock = cursor` → `INSERT chain_event ON CONFLICT (tx_hash, log_index) DO NOTHING` + update cursor **ในทรานแซกชันเดียวกัน**
- finalize step เมื่อผ่าน N confirmation block และ `block_hash` ยังตรง (ไม่ reorg)

### 2.3 Projector
- ทั้งสอง step FINALIZED → `merchant → ACTIVE` (`activated_at = now()`) + `operation → FINALIZED` + insert `webhook_delivery` — คอมเมนต์ sequence ย้ำว่า "ACTIVE เขียนได้จาก projector เท่านั้น" (ห้าม write path อื่นแก้ status นี้)
- step ใดล้ม → `operation → CHAIN_REVERTED` หรือ `MANUAL_REVIEW`, merchant คงอยู่ `PENDING` (ข้อมูลไม่หาย สั่ง provision ใหม่ได้ภายหลัง)

### Verify Phase 2
- contract test: mock chain ด้วย local hardhat node (อยู่แล้วใน `../blockchain-coupon-marketplace-loyalty`) ยืนยัน 2 signer แยกกันจริง, sequential step 1→2
- reorg test: indexer ต้องไม่ finalize ถ้า `block_hash` เปลี่ยน
- crash-recovery test: process ตายหลัง commit nonce ก่อน broadcast → retry ต้องไม่ double-spend nonce

---

## Phase 3 — Hardening / cross-cutting

- logging: redact password/private key ตาม `libs/logging`'s redact list (ของเดิมมีอยู่แล้วจาก plan หลัก) — merchant onboarding เป็น path แรกที่มี password จริงไหลผ่าน log
- error envelope: map exception ใหม่ทั้งหมดของ phase 1/2 เข้า `exception-registry.ts` ที่มีอยู่แล้ว (`error.code` ต้องสอดคล้อง pattern ของ auth/listings)
- reconcile `operations` module (FEAT-13, mock อยู่แล้ว) ให้ชี้ไปที่ entity เดียวกันกับที่ Phase 1 สร้าง — เลี่ยง duplicate model ของ `operation`/`operation_step`

---

## สรุปอันดับทำ

1. **Phase 0** decision checklist (รอ user เข้าตัดสินใจ ไม่ต้องรอโค้ด)
2. **Phase 1** ทำได้เลยตอนนี้ ไม่ติด dependency อะไร (`apps/api` เท่านั้น)
3. **Phase 2** รอ confirm scope ขยาย + Phase 0 decisions ปิดก่อน
4. **Phase 3** ทำคู่ไปกับ Phase 1/2 ไม่ใช่ลำดับท้ายตายตัว
