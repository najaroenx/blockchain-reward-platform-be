# Blockchain Reward Platform — NestJS backend

Backend สำหรับ coupon marketplace บน EVM กำลังย้าย stack กลับไปเป็น NestJS/TypeScript
จาก Python backend เดิม (ดู `legacy-python/` — ยังอยู่ครบ ใช้เป็นอ้างอิง business logic/schema
ที่ verify กับ smart contract แล้ว ดู `AGENTS.md` ก่อน implement ทุก feature)

[เติม THB โดยแอดมิน · สรุป BE-0802 ถึง BE-0804](docs/feat-12-changelog.md) · [วิธีทดสอบบน Sandbox](docs/thb-deposits.md)

โครงสร้างเป็น Nest monorepo สามแอป ตรงกับสามบทบาทเดิม:

```text
apps/
  api/      HTTP API
  worker/   PostgreSQL outbox worker
  indexer/  chain indexer
```

Worker มี runtime สำหรับ claim, ต่ออายุ lease, retry และกู้งานที่ lease หมดอายุ
โดย handler ของแต่ละ operation จะลงทะเบียนแยกตาม feature

## ติดตั้ง

สำหรับ Nest watch mode ให้ติดตั้ง Node.js 22, npm, Make และ Docker Compose แล้วรันคำสั่งจาก root ของ repo
สร้าง `.env` จาก [.env.example](.env.example) ถ้ายังไม่มี ตั้ง `DATABASE_URL` และสร้างคีย์สำหรับ API ตามตัวอย่างในไฟล์

[Compose ที่ root](compose.yaml) เปิด PostgreSQL ที่ `127.0.0.1:5432` และเก็บข้อมูลใน volume ของตัวเอง
ถ้ามี PostgreSQL ของ `legacy-python/` รันบนพอร์ตนี้อยู่ ให้ใช้ `DATABASE_URL` ของฐานเดิมแล้วข้าม `make db-up` หรือหยุด Compose เดิมก่อนเริ่ม Compose ที่ root

```bash
make install
make db-up
make migrate
```

## รันทั้งระบบด้วย Docker Compose

สร้าง `.env` จาก [.env.example](.env.example) แล้วตั้ง `AUTH_SIGNING_PRIVATE_KEY_PEM` สำหรับ API ถ้ามี `.env.api` ค่าในไฟล์นั้นจะทับค่าของ API จาก `.env`
ใส่ค่าจาก deployment ที่ตรวจสอบแล้วใน `.env.worker` และ `.env.indexer` ตามหัวข้อ [Worker](#worker-และ-postgresql) และ [Indexer Reader](#indexer-reader) ด้านล่าง
ตั้ง `RPC_URL` ให้ container เข้าถึงได้ ถ้า RPC รันบนเครื่องที่ใช้ Docker Desktop ให้ใช้ `host.docker.internal` เป็น hostname
ถ้า Worker ใช้ KMS ให้ส่ง AWS credentials ที่ Worker ใช้ได้ผ่าน `.env.worker`

```bash
docker compose up -d --build
docker compose ps -a
docker compose logs -f api worker indexer
```

Compose รอ PostgreSQL ผ่าน health check แล้วรัน TypeORM migrations ก่อนเริ่ม API, Worker และ Indexer คอนเทนเนอร์ `migrate` จบด้วยสถานะ `Exited (0)` เมื่อ migration สำเร็จ
เปิด API ที่ `http://127.0.0.1:3000/docs` และ Indexer ที่ `http://127.0.0.1:3001/` เปลี่ยนพอร์ตฝั่งเครื่องผ่าน `COMPOSE_API_PORT` และ `COMPOSE_INDEXER_PORT` ใน `.env` ได้
แอปใน Compose ใช้ฐาน `reward` ที่ `postgres:5432` โดยค่าเริ่มต้น ตั้ง `COMPOSE_DATABASE_URL` ใน `.env` เพื่อเลือก URL ที่ container เข้าถึงได้ ค่า `DATABASE_URL` ใน `.env` ใช้กับคำสั่งที่รันบนเครื่อง

หากต้องการรัน API กับ PostgreSQL ก่อนตั้งค่า RPC ให้ใช้ `docker compose up -d --build api`
ใช้ `docker compose down` เพื่อหยุดทั้งชุดและเก็บ volume ของ PostgreSQL ไว้

### HashiCorp Vault สำหรับ local

```bash
docker compose --profile vault up -d --wait vault
docker compose --profile vault exec vault vault status
```

เปิด Vault UI ที่ `http://127.0.0.1:8200/ui/` เปลี่ยนพอร์ตฝั่งเครื่องด้วย `COMPOSE_VAULT_PORT` ใน `.env`
Vault จะสร้าง root token สำหรับ local ตอนเริ่มและแสดงใน log ของ container หากต้องการกำหนด token เอง ให้ใส่ `VAULT_DEV_ROOT_TOKEN_ID` ใน `.env.vault` ซึ่ง Git ignore ไว้และโหลดเฉพาะ service นี้

Vault ใช้ dev mode และเก็บข้อมูลในหน่วยความจำสำหรับทดสอบ secrets บนเครื่อง ข้อมูลจะหายเมื่อ server หยุด

## รันเฉพาะ PostgreSQL ด้วย Docker Compose

รันคำสั่งเหล่านี้จาก root เพื่อเปิด PostgreSQL ตรวจสถานะ และดู log

```bash
docker compose up -d --wait postgres
docker compose ps postgres
docker compose logs --tail=50 postgres
```

หยุดเฉพาะ PostgreSQL และเก็บ volume ไว้ด้วย `make db-down`

## Migration (TypeORM)

Schema ย้ายมาจาก `legacy-python/migrations/versions/*.py` ทั้งหมดผ่าน
`alembic upgrade/downgrade --sql` แล้ว port SQL ตรง ๆ เข้า TypeORM migration
(libs/database/src/migrations/) — ตรวจแล้วว่า schema ที่ได้ (`pg_dump --schema-only`)
ตรงกับที่ Alembic สร้าง 100% (ยกเว้น `alembic_version` ที่เป็น bookkeeping เฉพาะฝั่ง Python)

```bash
make migrate
npm run migration:revert
npm run migration:show
npm run migration:generate -- libs/database/src/migrations/NNNN-Name
```

## รันแต่ละแอป

```bash
make api
make worker
make indexer
```

แยกเทอร์มินัลสำหรับแต่ละแอป ตั้ง `PORT` คนละค่าถ้ารัน API และ Indexer พร้อมกัน

## Build NestJS

Build ทั้งสามแอปด้วย `make build` หรือ `npm run build:all` ใช้ `make check` เพื่อรัน unit tests

```bash
make build
make check
```

## สร้าง Docker image

เลือก target จาก [Dockerfile ที่ root](Dockerfile) แล้วส่งค่าฐานข้อมูลและคอนฟิกของแอปตอนรัน container

```bash
docker build --target api -t reward-api .
docker build --target worker -t reward-worker .
docker build --target indexer -t reward-indexer .
```

BuildKit ใช้ layer cache ของ builder เดิมอัตโนมัติ แต่ละ target compile เฉพาะแอปของตัวเอง การแก้ `apps/worker/` จึงไม่ทำให้ API compile ใหม่ ส่วนการแก้ `libs/` อาจทำให้ target ที่ build ต้อง compile ใหม่

เมื่อต้องรัน `npm ci` อีกครั้ง npm จะใช้แพ็กเกจที่มีอยู่ใน cache ของ builder เพิ่ม `--progress=plain` ในคำสั่ง `docker build` เพื่อดูว่า layer ไหนขึ้น `CACHED`

ระหว่างพัฒนา `make api`, `make worker` และ `make indexer` จะเปิด Nest watch mode ให้แอปโหลดโค้ดใหม่เมื่อบันทึกไฟล์

## สมัครและเปิดร้าน

ผู้ดูแลสมัครบัญชีและ login ก่อน แล้วเรียก `POST /v1/merchants` ด้วย access token และ `Idempotency-Key`
API คืน `201` พร้อม wallet address และ `provisioning.operationId` ร้านเริ่มที่ `PENDING` และเปิดเป็น `ACTIVE` เอง
เมื่อ Worker ส่งธุรกรรมสองรายการและ Indexer ยืนยันว่าถึง finality แล้ว

[วิธีใช้ การตั้งค่า และการแก้ปัญหา](docs/merchant-onboarding.md)

`make sandbox-up` เปิดระบบครบทุกส่วน ร้านใหม่จึงเปิดเองได้ ส่วนคำสั่งด้านล่างเปิดเฉพาะ API กับ KMS จำลอง
ใช้ตรวจการสมัครโดยไม่มี chain ร้านจึงค้างที่ `PENDING`

### รันและทดสอบบน local

เปิด Docker แล้วรันจาก root ของ checkout ที่มีโค้ด BE-0302 ใช้ Docker Compose 2.24.4 ขึ้นไป

```bash
make be0302-local-test
```

คำสั่งนี้เปิด API, PostgreSQL และ KMS จำลองใน Compose project `brp-be0302-local`
จากนั้นส่งคำขอสมัครพร้อมกัน 20 ครั้ง และตรวจว่าได้คีย์ KMS กับงานใน outbox อย่างละรายการ
ใช้ได้ทันทีโดยไม่ต้องตั้งค่า AWS credentials หรือสร้างไฟล์ `.env` ตัว API สร้างคีย์ JWT สำหรับ local ตอนเริ่มรัน

สำหรับลองด้วยตัวเอง เปิด Swagger ที่ `http://127.0.0.1:3010/docs`
หรือใช้ [Postman collection](postman/merchants.postman_collection.json) โดยตั้ง `baseUrl` เป็น `http://127.0.0.1:3010` แล้วรันทุก folder ยกเว้น `Provision to ACTIVE` ซึ่งต้องใช้ Worker กับ Indexer
ใช้ `make be0302-local-up` เพื่อเริ่มระบบอย่างเดียว และ `make be0302-local-down` เพื่อหยุดระบบพร้อมเก็บข้อมูลใน PostgreSQL ไว้
หากพอร์ต 3010 ถูกใช้ ให้รันด้วย `BE0302_LOCAL_PORT=3011 make be0302-local-test`
คีย์ KMS จำลองอยู่ในหน่วยความจำและจะหายเมื่อหยุด container ส่วนข้อมูลร้านยังอยู่ใน PostgreSQL volume ของโครงการนี้

### ตั้งค่า AWS KMS

ตั้ง `MERCHANT_WALLET_KMS_REGION` ใน `.env.api` เมื่อรัน Compose หรือใน `.env` เมื่อรัน API บนเครื่อง
AWS SDK ใช้ credential provider chain ของ API สำหรับสิทธิ์ `kms:CreateKey` และ `kms:GetPublicKey` ส่วน Worker ใช้ `kms:Sign`
คีย์ wallet ใช้ `ECC_SECG_P256K1` และเก็บ key reference ใน PostgreSQL สำหรับงาน provision
เมื่อเว้น region ว่าง โหมด local/test จะใช้ wallet fixture และ production จะคืน `503 WALLET_UNAVAILABLE` สำหรับการสมัครใหม่

โควตาสมัครร้านต่อ IP ตั้งได้ด้วย `MERCHANT_SIGNUP_IP_LIMIT` ค่าเริ่มต้น 30 ครั้งต่อนาทีต่อ API instance
งาน [BE-0302](https://github.com/najaroenx/blockchain-reward-platform/issues/173) ครอบคลุมการสร้าง wallet และบันทึก outbox

## ทดสอบ Merchant Admin Login

| Endpoint | ใช้ทำอะไร |
| --- | --- |
| `POST /api/v1/auth/register` | สมัครบัญชีผู้ดูแลร้านก่อนสร้างร้าน |
| `POST /api/v1/auth/login` | เข้าสู่ระบบ รับ access token และ cookie `refresh_token` |
| `POST /api/v1/auth/platform/login` | เข้าสู่ระบบสำหรับผู้ดูแลแพลตฟอร์ม ไม่มี refresh token |
| `POST /api/v1/auth/refresh` | แลก refresh token เป็นชุดใหม่ |
| `POST /api/v1/auth/logout` | ออกจาก session ปัจจุบัน |
| `GET /api/v1/auth/sessions` | ดู session ที่ยังใช้ได้ของบัญชี |
| `DELETE /api/v1/auth/sessions` | ออกจากทุก session ของบัญชี |
| `GET /.well-known/jwks.json` | public key สำหรับตรวจ access token |

refresh token แต่ละตัวใช้ได้ครั้งเดียว ถ้าส่งตัวที่ใช้แล้วซ้ำ ระบบจะตอบ `401 SESSION_COMPROMISED` และยกเลิกทุก session ที่ต่อมาจากการเข้าสู่ระบบครั้งนั้น
ดูการเปลี่ยน signing key ที่ [docs/jwt-key-rotation.md](docs/jwt-key-rotation.md) และการจัดการบัญชีผู้ดูแลแพลตฟอร์มที่ [docs/platform-admin.md](docs/platform-admin.md)

เปิด `/docs` เพื่อเรียก API เอง หรือ import [Postman collection](postman/login.postman_collection.json) ตั้ง `baseUrl` แล้วรันทั้งชุดตามลำดับกับฐานทดสอบ
collection จะสมัครบัญชีใหม่ให้เอง ถ้าต้องการใช้บัญชีที่มีอยู่ ให้ตั้ง `loginEmail` และ `loginPassword` การรันจะยกเลิกทุก session ของบัญชีที่ใช้

ตั้งอายุ access token ของ Login และ Refresh ด้วย `AUTH_ACCESS_TOKEN_TTL_SECONDS` ค่าเริ่มต้นคือ 1 วัน (86,400 วินาที) หากปรับค่า ให้ตั้ง `accessTokenTtlSeconds` ใน Postman ให้ตรงกับ API

Login รับได้ 20 คำขอต่อ IP ภายใน 60 วินาทีโดยค่าเริ่มต้น ปรับได้จาก `LOGIN_IP_LIMIT` และ `LOGIN_IP_WINDOW_SECONDS` เมื่อได้ `423 ACCOUNT_LOCKED` หรือ `429 RATE_LIMITED` ให้รอตามจำนวนวินาทีใน header `Retry-After`

ถ้า API อยู่หลัง reverse proxy ให้ตั้ง `TRUSTED_PROXY_ADDRESSES` เป็น IP หรือ CIDR ของ proxy ที่เชื่อถือได้ คั่นด้วยจุลภาค และให้ proxy กำหนด `X-Forwarded-For` จาก IP ต้นทางที่ตรวจสอบได้ สำหรับการเรียก API โดยตรงให้เว้นค่านี้ว่างไว้ ระบบจะนับตาม IP ที่เชื่อมต่อเข้ามา

### สร้างข้อมูลทดสอบ

เปิด PostgreSQL ด้วย `make db-up` แล้วตั้ง `TEST_POSTGRES_URL` เป็น URL ของฐานทดสอบที่มีสิทธิ์สร้างฐานข้อมูล

```bash
export TEST_POSTGRES_URL='postgresql://reward:local-development-only@127.0.0.1:5432/reward'
npm run seed
```

สคริปต์สร้างฐาน `reward_seed` และรัน TypeORM migrations ให้ ตั้ง `DATABASE_URL` ของ API ให้ชี้ที่ `reward_seed` แล้วรัน `make api` บัญชีสำหรับร้าน `ACTIVE` และ `PENDING` อยู่ใน [fixture](tests/fixtures/accounts.json)

ชุดข้อมูลจาก [BE-0006](https://github.com/najaroenx/blockchain-reward-platform/issues/146) มีลูกค้าทดสอบ mock wallet และ signer ที่ปิดไว้, point type `REQUESTED` พร้อมงานใน outbox และ coupon draft สำหรับทดสอบแบบออฟไลน์

รัน seed ซ้ำได้โดยเก็บข้อมูลในฐานไว้ ใช้ `npm run seed -- --database reward_seed_demo` เพื่อสร้างฐานชื่ออื่น

ถ้าต้องการคืนฐาน `reward_seed` เป็นข้อมูลตั้งต้น ให้หยุด process ที่ต่อฐานนั้นก่อน แล้วรัน `npm run seed -- --reset` หากใช้ชื่อฐานอื่น ให้ใส่ `--database` ตามชื่อที่สร้างไว้ สคริปต์ reset เฉพาะฐานที่ seed ของ NestJS เคยสร้างไว้

### PostgreSQL stack regression

Use a disposable local PostgreSQL instance and an account with `CREATEDB`.
Set `TEST_STACK_POSTGRES_URL` to run the suite. It creates and removes uniquely
named databases to verify seed ownership, refreshed token access, and rollback.

```bash
export TEST_STACK_POSTGRES_URL='postgresql://USER:PASSWORD@127.0.0.1:PORT/postgres'
npm run test:e2e:api -- --runInBand stack-regression.e2e-spec.ts
```

Resolve point types awaiting business configuration before reverting migration
0027. A blocked rollback preserves the drafts and the migration record.

## สร้างสกุลแต้ม

`POST /api/v1/point-types` รับ `name`, `symbol`, `decimals: 18` และ `business` โดยต้องใช้ access token ของผู้ดูแลร้านและ header `Idempotency-Key` เมื่อรับคำขอแล้ว API คืน `202 Accepted` พร้อม `operationId` และสถานะ `REQUESTED` จากนั้น Worker จะสร้าง Token และตั้งค่าอัตโนมัติใน [operation เดียวกัน](docs/point-types.md)

## ลงขายและถอดรายการคูปองใน Marketplace

- `POST /api/v1/listings` รับ `couponTypeId`, `unitPrice`, `quantity` (`1..500`) และ `pointTypeId` (เมื่อชำระด้วยแต้ม ERC-20) พร้อม header `Idempotency-Key` คืน `202 Accepted` (`stepCount: 2` สำหรับ `setApprovalForAll` และ `listCoupon`)
- `DELETE /api/v1/listings/{listingId}` ถอดรายการขายที่ `ACTIVE` สำหรับเจ้าของรายการ (`MERCHANT_ADMIN`, `CUSTOMER`) หรือ `PLATFORM_ADMIN` พร้อม header `Idempotency-Key` คืน `202 Accepted` (`stepCount: 1` สำหรับ `delistCoupon`) โดยคืน `404` เหมือนกันเมื่อไม่พบรายการหรือรายการเป็นของผู้อื่น และคืน `409` (`LISTING_NOT_ACTIVE`, `LISTING_BUSY`) เมื่อสถานะไม่พร้อมหรือมีงานค้าง
- ดูรายละเอียดการตั้งค่า Worker, Indexer, การจัดการ reservation และชุดทดสอบได้ที่ [docs/marketplace-listings.md](docs/marketplace-listings.md) และ Postman collection ที่ [postman/listings.postman_collection.json](postman/listings.postman_collection.json)

`POINT_TYPE_ADMISSION_ENABLED` มีค่าเริ่มต้นเป็น `false` ก่อนเปิดใช้นอกชุดทดสอบ ให้รัน migration และตรวจว่า Worker รองรับ `POINT_TYPE_CREATE` กับ Factory ที่ตรวจสอบ deployment แล้ว งานส่งธุรกรรมและยืนยันผลอยู่ใน [BE-0503](https://github.com/najaroenx/blockchain-reward-platform/issues/198)

ทดสอบด้วย [Postman collection](postman/point-types.postman_collection.json) บนฐานทดสอบ ตั้ง `baseUrl` และใส่ `accessToken` จาก Login ในตัวแปร `pointTypeToken`

## วันหมดอายุในหน้าตลาด

Catalog คำนวณ `active` จากสถานะ listing และ `coupon_expires_at` ตอนอ่าน
รายการแสดงถึงสิ้นวินาทีหมดอายุ และจะออกจากหน้าตลาดทันทีที่เลยวินาทีนั้น

บนฐานใหม่ให้เปิด Marketplace projection โดยตั้ง `INDEXER_CONTRACT_ABI` เป็น
`Marketplace` หรือ `MarketplaceUpgradeable` และใช้ address ของ Marketplace กับ deployment block
ที่ตรวจสอบแล้ว สำหรับ UUPS ให้ใช้ address ของ proxy ตั้ง `INDEXER_MARKETPLACE_COUPON_ADDRESS`
เป็น Coupon ที่ Marketplace คืนจาก `couponContract()` แล้วเริ่ม Indexer
Reader ใช้ cursor เดียวและติดตาม contract เดียวต่อฐานข้อมูล ให้ใช้ฐานทดสอบแยกสำหรับ Marketplace

Indexer อ่าน listing และ `Coupon.getCouponData(typeId).expireDate` จากบล็อกเดียวกันหลังผ่าน
finality และบันทึกพร้อม checkpoint ค่าเริ่มต้นของ finality ในฐานใหม่คือ 12 บล็อก
RPC ต้องรองรับ `eth_call` แบบระบุ canonical block hash และอ่าน state ที่บล็อกนั้นได้
หากอ่าน contract ไม่สำเร็จ Indexer จะลองใหม่จาก checkpoint เดิม หาก reorg ข้าม checkpoint
ที่เผยแพร่แล้ว Indexer จะเข้าสู่ `MANUAL_REVIEW`

### รัน backend แยกจาก RustEVM และทดสอบสร้างประเภทคูปอง

ใช้ Docker Compose ที่รองรับ `!reset` และ Make รันจาก root ของ repo
ใช้ชุดนี้เฉพาะเครื่องพัฒนา เพราะคีย์ของบัญชีทดสอบเป็นข้อมูลสาธารณะ

```bash
make local-chain-up
make local-backend-up
make local-coupon-test
```

`reward-chain` เปิด RustEVM chain ID `235` ที่ `127.0.0.1:8545`
ใช้ image `bubbleentroni/rustevm:v1` สำหรับ `linux/arm64` เครื่อง x86 ต้องรองรับ ARM64 emulation
ไฟล์ `sandbox/rustevm/genesis.json` มาจาก image นี้ โดยเปลี่ยน chain ID จาก `234` เป็น `235`
เพื่อให้ worker ใช้คีย์ทดสอบได้ และเติมยอดเริ่มต้นให้ owner สำหรับจ่าย gas
กำหนด `--dev.block-time 2s` เพื่อให้ indexer รอ finality ได้แม้ไม่มีธุรกรรมใหม่

ส่วน `reward-rustevm-v2` ใช้ `compose.yaml` กับ `compose.local.yaml` และฐานข้อมูลแยก
bootstrap รอ migration และ RPC แล้ว deploy สัญญาจาก `sandbox/rustevm/contracts` ในครั้งแรก
ชุดนี้ใช้ Coupon Marketplace จาก `main` หลัง PR #15 ที่ `747cf5e` และใช้ Marketplace แบบ constructor
เมื่อต้องสร้างไฟล์ deploy ใหม่ ให้ compile revision นี้ใน repo ของสัญญาก่อน
แล้วรัน `SANDBOX_CONTRACTS_DIR=sandbox/rustevm/contracts npm run sandbox:sync-contracts` ใน repo นี้
การเปิด backend ซ้ำจะใช้ deployment เดิมที่บันทึกไว้ใน volume

worker กับ indexer ใช้ `http://chain:8545` ผ่านเครือข่าย `reward-blockchain-network` ที่ Compose ของ RustEVM สร้าง
เปิด [Swagger](http://127.0.0.1:3000/docs) เพื่อเรียก API เองได้
เมื่อ API เริ่มใหม่ให้ login อีกครั้ง เพราะคีย์ JWT เปลี่ยนทุกครั้ง

แต่ละครั้งที่รัน `make local-coupon-test` สคริปต์จะ login ด้วยร้านตัวอย่างและสร้างข้อมูลใหม่ผ่าน
`POST /v1/coupon-types` ตรวจว่า API ตอบ `202 REQUESTED` และ worker รับงานจาก outbox สำเร็จ
จากนั้นรอให้ operation เป็น `FINALIZED` และ coupon เป็น `LIVE`
สคริปต์เทียบ transaction hash และ type ID ใน PostgreSQL กับ event `CouponTypeCreated`
และตรวจชื่อกับวันที่ผ่าน `getCouponData` บนเชน
จำนวนที่กำหนดใน `totalSupply` อยู่ในฐานข้อมูล ขั้นตอนนี้ยังไม่ได้ mint คูปอง

ดู log ด้วย `docker compose -p reward-rustevm-v2 -f compose.yaml -f compose.local.yaml logs --tail 50 bootstrap worker indexer`
ใช้ `make local-backend-down` เพื่อหยุด backend โดยให้เชนทำงานต่อ
เมื่อต้องการหยุดทั้งสองชุด ให้หยุด backend ก่อนแล้วรัน `make local-chain-down`
คำสั่งเหล่านี้เก็บ volume ไว้ ใช้ข้อมูลเชน ฐานข้อมูล และ deployment ชุดเดียวกันเสมอ

### ทดสอบ Marketplace บน local chain

ใช้ [contract revision 747cf5e](https://github.com/corp-ais/blockchain-coupon-marketplace-loyalty/tree/747cf5e52d5b0a736a1e59a3608b3082d43031ed)
revision นี้กำหนด Hardhat 2 ใน `package.json` แต่ lockfile ระบุ Hardhat 3
ใช้ checkout แยกแล้วรัน `npm install --package-lock=false`, `npm run compile` และ `npx hardhat node --hostname 127.0.0.1` ใน repo ของ contract
จากนั้นใช้ PostgreSQL ฐานทดสอบใหม่และคีย์ JWT สำหรับ local ตามขั้นตอนติดตั้งด้านบน
แล้วรันจาก repo ของ backend

```bash
npm run migration:run
TEST_MARKETPLACE_RPC_URL=http://127.0.0.1:8545 \
TEST_MARKETPLACE_ARTIFACTS=../blockchain-coupon-marketplace-loyalty/artifacts \
npm run test:e2e:api -- --runInBand marketplace-catalog-chain.e2e-spec.ts
```

ชุดทดสอบ deploy contract, ลงขายคูปอง, mine บล็อกให้ผ่าน finality
และตรวจทั้งค่าใน DB กับผลที่ API คืนในวินาทีหมดอายุและวินาทีถัดไป

## Worker และ PostgreSQL

ใช้ PostgreSQL ที่รัน TypeORM ถึง migration `1732600000018-WorkerAttempt` แล้ว
กำหนด `DATABASE_URL` เป็น `postgresql://...` และตั้ง `WORKER_LEASE_SECONDS` ได้ ค่าเริ่มต้นคือ 30 วินาที
ค่าที่แก้จะมีผลเมื่อเริ่ม Worker ใหม่

`WorkerModule.register(handlers)` รับ map จาก operation kind ไปยัง handler แบบ async
handler เขียน DB ผ่าน connection ที่ได้รับเพื่อ commit ผลและ `outbox.sent_at` พร้อมกัน
งานที่ล้มจะได้ retry พร้อม backoff และมี event `WORKER_RETRY` ใน `operation_event`
งานที่ lease หมดอายุจะถูก claim ใหม่ได้ถ้าสถานะยังเป็น `PENDING` และไม่มีหลักฐานว่าเริ่มส่งธุรกรรม
entry point ลงทะเบียน `COUPON_TYPE_CREATE` สำหรับงานจาก `POST /v1/coupon-types`

ตั้ง `RPC_URL`, `CHAIN_ID`, `COUPON_CONTRACT_ADDRESS` และ `COUPON_CONTRACT_RUNTIME_HASH`
ให้ตรงกับ deployment ที่ตรวจสอบแล้ว Worker ตรวจ chain ID, runtime bytecode และ `owner()` ตอนเริ่มรัน
เพิ่ม signer ที่มี address ตรงกับ `owner()` และตั้ง `signer.key_ref` เป็น KMS key ID หรือ ARN ของ
secp256k1 signing key กำหนด `KMS_REGION` ให้ Worker สำหรับ chain local (`1337` หรือ `31337`)
ใช้ `COUPON_WORKER_LOCAL_PRIVATE_KEY` จาก environment ของเครื่องทดสอบได้ โดยเพิ่ม signer address
ของบัญชีทดสอบในตาราง `signer` ด้วย

Worker อ่าน `name`, `starts_at` และ `expires_at` จากรายการที่ API บันทึกไว้ แล้ว commit nonce,
`raw_tx` และ `tx_hash` พร้อม outbox acknowledgement ตัวส่งธุรกรรมอ่าน `raw_tx` หลัง commit
และใช้ bytes เดิมเมื่อ retry เมื่อ RPC รับธุรกรรม `operation` และ `operation_step` เป็น `SUBMITTED`
Indexer ใช้ `CouponTypeCreated` เพื่อยืนยัน operation แล้วเลื่อนชนิดคูปองเป็น `LIVE` เมื่อครบ finality

รันชุดทดสอบ Worker ด้วยฐาน PostgreSQL สำหรับทดสอบที่ migrate แล้ว

```bash
TEST_POSTGRES_URL='postgresql://USER:PASSWORD@localhost:5432/TEST_DB' npm run test:e2e:worker -- --runInBand
```

## Indexer Reader

รัน TypeORM migrations บน PostgreSQL แล้วตั้งค่าจาก deployment ที่ตรวจสอบแล้ว

| ตัวแปร | ค่า |
| --- | --- |
| `DATABASE_URL` | PostgreSQL ของ Indexer |
| `RPC_URL`, `CHAIN_ID` | RPC และ chain ID ของ deployment |
| `INDEXER_CONTRACT_ADDRESS` | address ของ contract ที่จะอ่าน log |
| `INDEXER_CONTRACT_ABI` | ABI ของ deployment ใช้ `Coupon`, `Marketplace`, `MarketplaceUpgradeable`, `THB` หรือ `Vault` |
| `INDEXER_MARKETPLACE_COUPON_ADDRESS` | เปิด Marketplace projection ด้วย address ของ Coupon ที่ Marketplace ผูกไว้ |
| `INDEXER_START_BLOCK`, `INDEXER_START_BLOCK_HASH` | block เริ่มอ่านและ canonical hash จาก deployment record |
| `INDEXER_BATCH_SIZE` | จำนวนบล็อกต่อ transaction ค่าเริ่มต้น 5 |
| `INDEXER_LEASE_SECONDS` | อายุ lease ค่าเริ่มต้น 30 วินาที |
| `INDEXER_POLL_MS` | เวลารอระหว่างรอบ ค่าเริ่มต้น 1,000 มิลลิวินาที |

รัน `npm run start:dev -- indexer` จากโฟลเดอร์ repo กำหนด `PORT` หากรัน API
บนเครื่องเดียวกัน Indexer เก็บ topics และ data พร้อมผล decode และ cursor ใน transaction เดียว
ผล decode เป็น `DECODED` เมื่อพบ ABI และอ่าน args ได้, `UNKNOWN` เมื่อไม่รู้จัก topic,
และ `MALFORMED` เมื่อ topic ตรงกับ ABI แต่ถอด args ไม่ได้ ค่า integer ใน args เป็น string ฐานสิบ
event `CouponRedeemed` ของ Marketplace ใช้ชื่อ `MarketplaceCouponRedeemed` ในฐานข้อมูล

หากเว้น `INDEXER_CONTRACT_ABI` จะเก็บ raw log เป็น `UNPROCESSED` เมื่อตั้งค่า ABI แล้ว restart
Indexer จะทยอยถอด raw log เดิมที่ยังไม่ถูก apply และไม่ถูก orphan โดยใช้ cursor เดิม

เมื่อ restart จะอ่านต่อจาก cursor ที่ commit แล้ว หลังรัน migration `1732600000023` Reader จะค้นหา
บล็อกสุดท้ายที่ hash ตรงกันเมื่อพบ fork ถ้าย้อนได้ จะเก็บบล็อกและ event เดิมเป็น orphan,
เลื่อน operation ที่กระทบเป็น `ORPHANED` และสร้าง projection คืนจากสายที่ยังใช้ได้
เมื่อธุรกรรมสร้างชนิดคูปองเดิมกลับมาอยู่ในบล็อกใหม่ Indexer จะยืนยัน operation ได้อีกครั้ง

ถ้า fork เกิน finality depth, กระทบข้อมูล final, ข้าม deployment anchor หรือยังไม่มี policy ที่มีผล
Indexer จะบันทึก `MANUAL_REVIEW` ใน `reorg_log` และผูกกับ `indexer_cursor.review_reorg_id`
Reader จะหยุดอ่านต่อแม้ restart ตรวจ log `indexer_reorg` เพื่อดูผลและรหัสรายการ reorg

เมื่อเปิด Decoder ให้รัน migration `1732600000020` เพื่อให้ Indexer เรียก SQL projector หลัง commit raw log
Projector จับคู่ `CouponTypeCreated` กับ `operation_step.tx_hash` แล้วสร้าง `coupon_type_chain`
พร้อมเปลี่ยน operation และ step จาก `SUBMITTED` เป็น `CONFIRMED`

Migration `1732600000025` เพิ่ม Projector สำหรับ `COUPON_ISSUE` เมื่อมี issue batch และ mint steps ที่บันทึกไว้
Indexer ตรวจชนิดคูปอง จำนวน และ wallet สถานะ `LIVE` ของร้านจาก `CouponMinted` แล้วเพิ่ม holding
หนึ่งครั้งต่อ step operation เป็น `CONFIRMED` เมื่อครบทุก step ส่วน API ออกรหัสและ Worker สำหรับส่ง mint
อยู่ในงาน feature [Issue #234](https://github.com/najaroenx/blockchain-reward-platform/issues/234)

รัน TypeORM migrations ก่อนเปิด Finality หากตาราง `finality_config` ว่าง migration `1732600000024`
จะเพิ่ม policy `fin_v1` ที่ `depth_blocks = 12` ตามค่าอ้างอิงของ Reward Platform และเริ่มมีผลเมื่อรัน migration
[FEAT-14](https://github.com/najaroenx/blockchain-reward-platform/blob/3e48b92668eb0793c6b832a1700d8bc7f0dc4403/reference/feat-14/README.md)

ฐาน Indexer ใช้หนึ่ง network และเลือก policy ล่าสุดที่ `effective_from` มีผลแล้ว ฐานที่มี policy อยู่แล้วใช้ชุดเดิม
หากยังไม่มีแถวที่มีผล คูปองรออยู่ที่ `REQUESTED` เมื่อ cursor สูงกว่าบล็อกของ event อย่างน้อยตาม depth
operation และ step จะเปลี่ยนเป็น `FINALIZED` พร้อมกับคูปองเป็น `LIVE`
เวลา `live_at` บอกเวลาที่ผลบน chain ถือว่า final ส่วนช่วงที่คูปองใช้ได้ขึ้นกับเวลาเริ่มและหมดอายุ

หาก event จับคู่กับ kind ที่ยังไม่มี projector จะพบ `indexer_projector_rejected` พร้อมรหัสของ kind
รอบการ apply จะ rollback และ raw log ยังอยู่ในฐานข้อมูล ให้ตรวจ kind ที่ระบุก่อนดำเนินการต่อ

ชุดทดสอบ Reader และ Projector ใช้ฐาน PostgreSQL ทดสอบใหม่ที่ migrate แล้ว

```bash
TEST_INDEXER_POSTGRES_URL='postgresql://USER:PASSWORD@localhost:5432/TEST_DB' npm run test:e2e:indexer -- --runInBand
```

## Replay Indexer projections

รัน migration `1732600000022` แล้วใช้ `DATABASE_URL` ของ Indexer

```bash
npm run indexer:replay
npm run indexer:replay -- --from-block 100 --to-block 200
```

ช่วงรวมบล็อกต้นและปลาย ค่าเริ่มต้นคือบล็อก 0 ถึง cursor ปัจจุบัน ช่วงที่เลือกใช้ระบุกลุ่ม projection
ที่จะสร้างใหม่ จากนั้นอ่านประวัติของกลุ่มนั้นทั้งช่วงก่อนและหลังเพื่อคงยอดล่าสุด
รองรับ `coupon_holding`, `point_balance`, `coupon_redemption` และตรวจหรือกู้ mapping
ของการสร้างชนิดคูปองที่ยืนยันแล้ว ข้อมูลที่ replay มาจาก event ที่ apply แล้วใน canonical chain

คำสั่งใช้ lock เดียวกับ Indexer ถ้ามี process ถือ lock อยู่จะจบด้วย exit code `75` และลองใหม่ได้
ผลลัพธ์แสดงช่วง จำนวน event ที่ใช้สร้าง projection และจำนวน mapping ที่ตรวจหรือกู้

ทดสอบ replay ด้วยฐาน PostgreSQL ทดสอบแยกที่ migrate แล้ว

```bash
TEST_INDEXER_REPLAY_POSTGRES_URL='postgresql://USER:PASSWORD@localhost:5432/TEST_DB' npm run test:e2e:indexer -- --runInBand replay
```

ทดสอบ reorg ด้วยฐาน PostgreSQL ทดสอบแยกที่ migrate แล้ว

```bash
TEST_INDEXER_REORG_POSTGRES_URL='postgresql://USER:PASSWORD@localhost:5432/TEST_DB' npm run test:e2e:indexer -- --runInBand reorg
```

## Test

```bash
npm run test       # unit tests ทุกแอป
npm run test:e2e:api
npm run test:e2e:worker
npm run test:e2e:indexer
npm run lint
npm run build
```
