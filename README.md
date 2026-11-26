# Blockchain Reward Platform — NestJS backend

Backend สำหรับ coupon marketplace บน EVM กำลังย้าย stack กลับไปเป็น NestJS/TypeScript
จาก Python backend เดิม (ดู `legacy-python/` — ยังอยู่ครบ ใช้เป็นอ้างอิง business logic/schema
ที่ verify กับ smart contract แล้ว ดู `AGENTS.md` ก่อน implement ทุก feature)

โครงสร้างเป็น Nest monorepo สามแอป ตรงกับสามบทบาทเดิม:

```text
apps/
  api/      HTTP API
  worker/   transaction worker (ยังไม่ implement)
  indexer/  chain indexer (ยังไม่ implement)
```

สถานะ: scaffold เปล่า + schema เต็ม (migration 17 ตัวแรก ย้ายมาจาก `legacy-python/migrations`
ครบ 1:1 ผ่าน TypeORM) ยังไม่มี entity/business logic ใด ๆ ย้ายมา

## ติดตั้ง

ต้องมี Node.js (เทสกับ v22), npm, และ PostgreSQL (ดู `legacy-python/compose.yaml`
สำหรับ container local) ตั้ง `DATABASE_URL` ใน `.env` (ดู `.env.example`)

```bash
npm install
```

## Migration (TypeORM)

Schema ย้ายมาจาก `legacy-python/migrations/versions/*.py` ทั้งหมดผ่าน
`alembic upgrade/downgrade --sql` แล้ว port SQL ตรง ๆ เข้า TypeORM migration
(libs/database/src/migrations/) — ตรวจแล้วว่า schema ที่ได้ (`pg_dump --schema-only`)
ตรงกับที่ Alembic สร้าง 100% (ยกเว้น `alembic_version` ที่เป็น bookkeeping เฉพาะฝั่ง Python)

```bash
npm run migration:run
npm run migration:revert
npm run migration:show
npm run migration:generate -- libs/database/src/migrations/NNNN-Name
```

## รันแต่ละแอป

```bash
npm run start:dev -- api
npm run start:dev -- worker
npm run start:dev -- indexer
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
