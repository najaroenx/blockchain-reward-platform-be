# SQL acceptance suite (FEAT-01 .. FEAT-14)

ไฟล์ `.sql` ในโฟลเดอร์นี้ port มาจาก `legacy-python/tests/sql/feat01_acceptance.sql` ถึง
`feat14_acceptance.sql` แบบ 1:1 — เป็น raw SQL ที่เขียนไว้ตั้งแต่ตอนพัฒนา schema เดิม
เพื่อพิสูจน์ว่า **constraint/trigger ของฐานข้อมูลเองบังคับกฎทางธุรกิจได้จริง** ไม่ใช่แค่หวังว่า
application code จะเช็คถูก — เทียบ requirement ของแต่ละ FEAT กับ ABI ของ contract จริง
(ดู `docs/reference-findings.md` ของฝั่ง legacy-python) ไม่ใช่เดาจาก spec

แต่ละไฟล์ตรงกับ 1 migration/1 FEAT:

| ไฟล์ | FEAT | migration (`libs/database/src/migrations/`) | เคส |
|---|---|---|---|
| `feat01_acceptance.sql` | 01 chain safety (outbox, signer nonce, step tx) | `1732600000003-Feat01ChainSafety.ts` | 14 |
| `feat02_acceptance.sql` | 02 customer/OTP | `1732600000004-Feat02CustomerOtp.ts` | 39 |
| `feat03_acceptance.sql` | 03 revoke reason | `1732600000005-Feat03RevokeReason.ts` | 16 |
| `feat04_acceptance.sql` | 04 point type | `1732600000006-Feat04PointType.ts` | 19 |
| `feat05_acceptance.sql` | 05 reservation / point lots | `1732600000007-...008-...ts` | 24 |
| `feat06_acceptance.sql` | 06 balance reads | `1732600000009-Feat06BalanceReads.ts` | 21 |
| `feat07_acceptance.sql` | 07 coupon type | `1732600000010-Feat07CouponType.ts` | 28 |
| `feat08_acceptance.sql` | 08 listing | `1732600000011-Feat08Listing.ts` | 30 |
| `feat09_acceptance.sql` | 09 delist | `1732600000012-Feat09Delist.ts` | 36 |
| `feat10_acceptance.sql` | 10 purchase | `1732600000013-Feat10Purchase.ts` | 41 |
| `feat11_acceptance.sql` | 11 redeem | `1732600000014-Feat11Redeem.ts` | 20 |
| `feat12_acceptance.sql` | 12 deposit / mint | `1732600000015-Feat12DepositMint.ts` | 42 |
| `feat13_acceptance.sql` | 13 operation status / webhook | `1732600000016-Feat13OperationStatus.ts` | 48 |
| `feat14_acceptance.sql` | 14 indexer | `1732600000017-Feat14Indexer.ts` | 53 |

ไฟล์เหล่านี้ไม่ผูกกับ feature ใดใน `apps/api` โดยตรง — ทดสอบที่ชั้น schema/trigger ของ
Postgres เองเท่านั้น ใช้ได้แม้ feature ที่เกี่ยวข้องยังไม่ถูก implement ใน backend เลย
(เช่น coupons/points/deposit/redeem/indexer ที่ยังเป็น skeleton เปล่าตอนนี้)

## ทำไมต้องมีไฟล์พวกนี้

migration ของเราใน `libs/database/src/migrations` ย้ายมาจาก Alembic แบบ 1:1 (ดู README
หลักของ repo) แต่ "ย้าย SQL มาเหมือนเดิม" ไม่ได้แปลว่า trigger/constraint เหล่านั้น
**ทำงานถูกจริง** เวลารันกับ Postgres — ไฟล์พวกนี้คือของเดิมที่พิสูจน์ไว้แล้วว่าทำงานถูก
เอามารันกับ schema ที่ port มา ก็เท่ากับยืนยันว่า behavior ตรงกันจริง ไม่ใช่แค่ DDL
เหมือนกันบนกระดาษ

## วิธีรัน

### ผ่าน jest (แนะนำ — รวมกับชุด e2e ปกติ)

```bash
npm run test:e2e:api
```

ตัว [`sql-acceptance.e2e-spec.ts`](../sql-acceptance.e2e-spec.ts) จะวนรันทั้ง 14 ไฟล์
ผ่าน `psql` อัตโนมัติ (ต้องมี `psql` ใน `PATH` และ `DATABASE_URL` ชี้ไปที่ Postgres
ที่ migrate ล่าสุดแล้ว) แต่ละไฟล์เป็น 1 test case — ถ้าไฟล์ไหนมีแถวที่ verdict เป็น
`FAIL` หรือ `ERROR` test นั้นจะแดง พร้อม paste ผลลัพธ์เต็มของ `psql` ให้ใน error message

รันไฟล์เดียวได้ด้วย:

```bash
npx jest --config ./apps/api/test/jest-e2e.json sql-acceptance -t "feat08"
```

### รันตรงด้วย psql (เวลา debug)

```bash
psql "$DATABASE_URL" -f apps/api/test/sql/feat08_acceptance.sql
```

จะเห็นตารางผลแบบ aligned ท้ายไฟล์ มีคอลัมน์ `ผล` (verdict) ต่อเคส และสรุปจำนวนรวมบรรทัดสุดท้าย

## อ่านผล

ทุกไฟล์รันใน `BEGIN ... ROLLBACK` เดียว — **ไม่มีผลข้างเคียงกับฐานข้อมูลจริง** รันซ้ำกี่รอบก็ได้

verdict ที่เจอได้:

| verdict | แปลว่า |
|---|---|
| `PASS` | ฐานข้อมูลบังคับกฎนี้ได้จริง |
| `FAIL` | ฐานข้อมูลยอมให้ทำสิ่งที่ไม่ควรยอม หรือถูกปฏิเสธด้วย constraint คนละตัวกับที่ทดสอบ — **บั๊ก** |
| `ERROR` | ตัว test เองรันไม่ได้ (fixture ไม่เข้ากับ schema ปัจจุบัน) — ต้องดูว่า schema เปลี่ยนไปจนไฟล์ test ล้าสมัยหรือยัง |
| `APP` | กฎนี้ legacy-python บังคับที่ชั้น application code ไม่ใช่ที่ฐานข้อมูล — ข้ามได้ ไม่เกี่ยวกับ schema |
| `DEFER` | เป็นคำถาม design ที่ยังไม่ตัดสินใจอยู่แล้วตั้งแต่ฝั่ง legacy-python (เช่น event trigger กันคอลัมน์ private key) — ไม่ใช่บั๊ก |

เฉพาะ `FAIL`/`ERROR` เท่านั้นที่ทำให้ jest test แดง — `APP`/`DEFER` ถือว่าผ่าน

## ต่างจากต้นฉบับ (legacy-python/tests/sql) 2 จุด

1. **ทุกไฟล์**: บรรทัดแสดง migration ล่าสุด เปลี่ยนจาก
   `SELECT version_num FROM alembic_version` (Alembic) เป็น
   `SELECT name FROM typeorm_migrations ORDER BY "timestamp" DESC LIMIT 1` (TypeORM
   ใช้ตารางเก็บ migration คนละชื่อ/คนละ schema) — เป็นแค่บรรทัดแสดงผล ไม่กระทบ verdict ใด ๆ

2. **เฉพาะ `feat05_acceptance.sql`**: fixture ของ point lot ใน T2 ย้ายจากผูกกับเวลาตรึง
   `pg_temp.t0()` (ค่าคงที่ในอดีต) มาผูกกับ `now()` จริงแทน เพราะ
   `trg_point_reservation_balance` (T3-T6) เรียก `f_available_points(..., now())`
   ด้วยนาฬิกาจริงอยู่ภายใน trigger เอง — pin จาก test ไม่ได้ ถ้า fixture ยังผูกกับวันที่
   ในอดีต พอเวลาจริงเลยวันที่ lot ในไฟล์ test ไปก็จะ FAIL เอง (ยืนยันแล้วว่าไม่ใช่บั๊กจาก
   migration — diff ตัว trigger function กับต้นฉบับ Python แล้วตรงกัน byte ต่อ byte)

## ควรรันซ้ำเมื่อไหร่

รัน `npm run test:e2e:api` (มีชุดนี้รวมอยู่แล้ว) หลังแก้ไฟล์ใน
`libs/database/src/migrations/` ทุกครั้ง โดยเฉพาะถ้าแก้ migration ที่ชื่อ/เลขตรงกับ
ตารางด้านบน ไฟล์ไหน `FAIL`/`ERROR` ขึ้นมาใหม่ แปลว่า migration ตัวนั้นทำ behavior
เพี้ยนไปจากที่ FEAT นั้นต้องการ
