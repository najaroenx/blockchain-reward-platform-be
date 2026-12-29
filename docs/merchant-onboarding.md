# เปิดร้านใหม่ (FEAT-01)

ร้านใหม่เริ่มที่ `PENDING` และเปิดเป็น `ACTIVE` เองเมื่อธุรกรรมบน chain สองรายการถึง finality
เอกสารนี้อธิบาย API, การตั้งค่า Worker กับ Indexer และวิธีตรวจเมื่อร้านค้างอยู่ที่ `PENDING`

> สัญญาที่ใช้งานจริงยังไม่ได้ยืนยัน (`deployment_status: "unverified"` ใน `libs/contracts/src/abi/manifest.json`)
> ก่อนเปิดใช้นอก sandbox ต้องมี address, block เริ่มต้นพร้อม hash และผลยืนยันว่า chain รับ gas price เป็น 0

## ลองบน sandbox

```bash
make sandbox-up
npx newman run postman/merchants.postman_collection.json
```

| Folder | ตรวจอะไร | ต้องเปิด |
| --- | --- | --- |
| `Sign up` | สมัคร ล็อกอิน สร้างร้าน และส่งคำขอเดิมซ้ำ | API |
| `Rejected requests` | ข้อมูลผิด `Idempotency-Key` ผิด และไม่ได้ล็อกอิน | API |
| `Provision to ACTIVE` | รอจนร้านเปิด แล้วสร้างประเภทคูปอง | API, Worker และ Indexer |
| `Access by another admin` | ผู้ดูแลคนอื่นอ่านร้านและ operation นี้ไม่ได้ | API |

ทุก folder ใช้ค่าจาก `Sign up` จึงต้องรัน folder นี้ก่อนเสมอ ถ้าเปิดเฉพาะ API ให้เลือก folder ด้วย `--folder`

```bash
npx newman run postman/merchants.postman_collection.json --env-var baseUrl=http://127.0.0.1:3010 \
  --folder "Sign up" --folder "Rejected requests" --folder "Access by another admin"
```

Sandbox ใช้ finality 2 block
และสร้าง block ทุก 2 วินาที ร้านจึงเปิดในราว 6 block หรือประมาณ 12 วินาที

ชุด `make local-backend-up` ที่ใช้ RustEVM ยังไม่เปิดขั้นตอนนี้ ร้านใหม่ในชุดนั้นจะค้างที่ `PENDING`

## ลำดับการเรียก API

| ลำดับ | คำขอ | ผล |
| --- | --- | --- |
| 1 | `POST /api/v1/auth/register` | `201` พร้อม `adminId` |
| 2 | `POST /api/v1/auth/login` | `200` พร้อม access token และ cookie `refresh_token` |
| 3 | `POST /v1/merchants` พร้อม `Idempotency-Key` และ `{"name": "..."}` | `201` ร้านเป็น `PENDING`, `wallet.ready` เป็น `false` และมี `provisioning.operationId` |
| 4 | `GET /v1/operations/{operationId}` | ความคืบหน้าของสองธุรกรรม |
| 5 | `GET /v1/merchants/{merchantId}` | เมื่อเสร็จ ร้านเป็น `ACTIVE` และ `wallet.ready` เป็น `true` |
| 6 | `POST /api/v1/auth/refresh` | access token ใหม่ที่มี `merchantId` |

ทำลำดับ 6 ก่อนเรียก API ที่ต้องรู้ว่าเป็นร้านไหน เช่น `POST /v1/coupon-types` ถ้าใช้ token จากลำดับ 2 จะได้
`403 MERCHANT_REQUIRED` และถ้าร้านยังไม่เปิดจะได้ `422 MERCHANT_WALLET_NOT_READY`

`/api/v1/merchants` ใช้ได้เหมือน `/v1/merchants`

| Error | เกิดเมื่อ |
| --- | --- |
| `401 UNAUTHENTICATED` | ไม่มี token หรือ session ใช้ไม่ได้แล้ว |
| `400 IDEMPOTENCY_KEY_REQUIRED` | ไม่ได้ส่ง `Idempotency-Key` |
| `409 IDEMPOTENCY_KEY_IN_PROGRESS` | คำขอเดิมยังทำงานอยู่ ส่งซ้ำได้หลังเวลาใน `Retry-After` |
| `409 IDEMPOTENCY_KEY_REUSED` | ใช้ key เดิมกับข้อมูลใหม่ |
| `409 ADMIN_ALREADY_HAS_MERCHANT` | ผู้ดูแลคนนี้มีร้านแล้ว |
| `503 WALLET_UNAVAILABLE` | สร้าง key ใน KMS ไม่สำเร็จ |

## สองธุรกรรมบน chain

| Step | ธุรกรรม | ผู้เซ็น | Event ที่ยืนยันผล |
| --- | --- | --- | --- |
| 1 `whitelistMerchant` | `Marketplace.addToWhitelist(wallet)` | เจ้าของ `Marketplace` | `AddressWhitelisted` จาก `Marketplace` |
| 2 `setApprovalForAll` | `Coupon.setApprovalForAll(marketplace, true)` | wallet ของร้านใน KMS | `ApprovalForAll` จาก `Coupon` |

| ช่วง | Step 1 | Step 2 | Operation | ร้าน | Wallet |
| --- | --- | --- | --- | --- | --- |
| ส่ง step 1 | `SUBMITTED` | `PENDING` | `SUBMITTED` | `PENDING` | `REQUESTED` |
| พบ event ของ step 1 | `CONFIRMED` | `PENDING` | `SUBMITTED` | `PENDING` | `REQUESTED` |
| step 1 ถึง finality | `FINALIZED` | `PENDING` | `SUBMITTED` | `PENDING` | `REQUESTED` |
| ส่ง step 2 | `FINALIZED` | `SUBMITTED` | `SUBMITTED` | `PENDING` | `REQUESTED` |
| พบ event ของ step 2 | `FINALIZED` | `CONFIRMED` | `CONFIRMED` | `PENDING` | `REQUESTED` |
| step 2 ถึง finality | `FINALIZED` | `FINALIZED` | `FINALIZED` | `ACTIVE` | `LIVE` |

แถวสุดท้ายบันทึกใน transaction เดียว ฐานข้อมูลไม่ยอมให้ร้านเป็น `ACTIVE` ถ้าสอง step ยังไม่ final, wallet ยังไม่ `LIVE` หรือ operation ไม่ได้อยู่ที่ `CONFIRMED`/`FINALIZED` (เช่น ค้างที่ `MANUAL_REVIEW`)

Worker บันทึกธุรกรรมที่เซ็นแล้วก่อนส่ง ถ้า Worker หยุดกลางทาง รอบถัดไปจะส่งธุรกรรมเดิมด้วย hash และ nonce เดิม

## ตั้งค่า Worker

| ตัวแปร | ค่า |
| --- | --- |
| `MERCHANT_PROVISION_ENABLED` | `true` |
| `RPC_URL`, `CHAIN_ID` | chain ที่รับ gas price เป็น 0 เพราะ wallet ของร้านไม่มีเหรียญ |
| `MARKETPLACE_CONTRACT_ADDRESS`, `COUPON_CONTRACT_ADDRESS` | สัญญาที่ผูกกันอยู่ |
| `KMS_REGION` | region ของ key ร้าน |
| `MERCHANT_PROVISION_OWNER_KMS_KEY_ID` | key ของเจ้าของ `Marketplace` ใน KMS |
| `MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY` | ใช้แทน KMS ได้เฉพาะ chain `235`, `1337` และ `31337` |
| `MARKETPLACE_CONTRACT_ABI`, `MARKETPLACE_CONTRACT_RUNTIME_HASH` | ไม่บังคับ |

ตั้ง key ของเจ้าของเพียงแบบเดียว Worker จะไม่เริ่มถ้า chain ID, สัญญา หรือ key ไม่ตรงกับ `Marketplace.owner()`

สิทธิ์ AWS KMS

| แอป | สิทธิ์ |
| --- | --- |
| API | `kms:CreateKey`, `kms:GetPublicKey` |
| Worker | `kms:Sign` บน key ของร้าน และ `kms:GetPublicKey`, `kms:Sign` บน key ของเจ้าของ |

## ตั้งค่า Indexer

ตั้ง `MARKETPLACE_CONTRACT_ADDRESS` และ `COUPON_CONTRACT_ADDRESS` เพิ่มจาก[ค่าพื้นฐานของ Indexer](../README.md#indexer-reader)
ถ้าขาดตัวใดตัวหนึ่ง Indexer จะไม่ติดตามการเปิดร้าน ร้านจะค้างที่ `PENDING` โดยไม่มี error

## เมื่อร้านค้างที่ `PENDING`

ดูสถานะและธุรกรรมก่อน

```sql
SELECT o.id, o.status, o.error_note, s.step_index, s.name, s.status AS step_status, s.tx_hash
  FROM operation o JOIN operation_step s ON s.operation_id = o.id
 WHERE o.kind = 'MERCHANT_PROVISION' AND o.subject_id = 'mch_...'
 ORDER BY o.created_at, s.step_index;
```

| สิ่งที่เห็น | สาเหตุที่เป็นไปได้ | ทำอย่างไร |
| --- | --- | --- |
| step 1 `PENDING` | Worker ไม่ทำงาน หรือไม่ได้เปิด `MERCHANT_PROVISION_ENABLED` | ตรวจ log ตอนเริ่ม Worker |
| step 1 `FINALIZED`, step 2 `PENDING` | เซ็นด้วย key ของร้านไม่ได้ หรือ chain คิด gas | หา `merchant_provision_operation_retry` ใน log ของ Worker ระบบลองใหม่เอง |
| step `SUBMITTED` นาน | Indexer ไม่ได้ตั้ง address ครบ หรือธุรกรรมยังไม่เข้า block | ตรวจค่า Indexer และ `tx_hash` บน chain |
| Indexer log `indexer_merchant_provision_rejected` | ธุรกรรมหรือ event ไม่ตรงกับร้าน | ตรวจ `reason` ใน log ร้านอื่นยังทำงานต่อ |
| Operation `ORPHANED` | block ถูกยกเลิกก่อน finality | รอ Worker ส่งธุรกรรมเดิมซ้ำ |
| Operation `CHAIN_REVERTED` | สัญญาปฏิเสธธุรกรรม | ข้อมูลร้านยังอยู่ ยังไม่มี API สำหรับสั่งใหม่ |
| Indexer หยุดอ่านและมี `MANUAL_REVIEW` ใน `reorg_log` | block ที่ final แล้วถูกยกเลิก | ให้ผู้ดูแลระบบตรวจก่อน ร้านที่เปิดแล้วจะไม่ถูกปิดเอง |

อย่าแก้ร้านเป็น `ACTIVE` ด้วยมือ

## ถอยกลับ

1. ตั้ง `MERCHANT_PROVISION_ENABLED=false` แล้ว restart Worker ร้านใหม่ยังสมัครได้และจะรอที่ `PENDING`
2. รอให้ธุรกรรมที่ส่งแล้วถึง finality จึงถอย Indexer
3. เมื่อเปิดกลับ Worker จะทำงานที่ค้างต่อ

## ทดสอบ

ใช้ฐาน PostgreSQL 17 ที่ migrate ใหม่ และ chain ทดสอบที่ gas เป็น 0 เช่น Besu จาก `sandbox/besu`

```bash
npm run build:all
export TEST_POSTGRES_URL='postgresql://USER:PASSWORD@localhost:5432/TEST_DB'
export TEST_MERCHANT_PROVISION_RPC_URL=http://127.0.0.1:8545
npm run test:e2e:api -- merchant-provision-full
```

ชุดนี้เปิด API, Worker และ Indexer จาก `dist` เป็น process จริง แล้วตรวจตั้งแต่สมัครจนสร้างประเภทคูปองได้
พร้อมตรวจว่าไม่มีรหัสผ่าน private key หรือ token ใน log

ชุดของแต่ละแอปต้องใช้ฐานแยกกัน

```bash
npm run test:e2e:worker -- merchant-provision
TEST_INDEXER_MERCHANT_POSTGRES_URL='postgresql://USER:PASSWORD@localhost:5432/OTHER_TEST_DB' \
  npm run test:e2e:indexer -- merchant-provision
```

ชุดของ Indexer ล้างข้อมูลในฐานที่ระบุทุกครั้ง และมีเกณฑ์เวลา 500 ms สำหรับ 50 ร้าน
ให้วัดโดยไม่ใช้ `--detectOpenHandles` เพราะ option นี้ทำให้ชุดทดสอบช้าลงจนเกินเกณฑ์
