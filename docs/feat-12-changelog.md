# FEAT-12 · ประวัติการเปลี่ยนขอบเขต

## ขอบเขตปัจจุบัน · แอดมินเติมได้อย่างเดียว

คำสั่งเปลี่ยนยอดที่ `PLATFORM_ADMIN` ทำได้ใน FEAT-12 คือเติม THB ให้ร้านเท่านั้น แอดมินยังดูประวัติได้ เมื่อยืนยันแล้วจะเปลี่ยนร้าน แก้ยอด ยกเลิก หักคืน หรือสั่ง Burn ผ่านระบบฝากเงินไม่ได้

[BE-0805 · #264](https://github.com/najaroenx/blockchain-reward-platform/issues/264) อยู่นอกขอบเขตปัจจุบัน ทั้งการตีกลับและคิวตรวจยอดจาก PSP เก็บประวัติการตีกลับเดิมไว้อ่านย้อนหลัง การตรวจหลักฐานก่อน Mint และการติดตามธุรกรรมที่ล้มเหลวยังเป็นงานของ BE-0803 และ BE-0804

### จำนวนเงินที่รับและแสดงผ่าน API

POST และ GET ใช้ `amount` เป็นสตริงหน่วยบาท เช่น `"100.50"` แทน `amountSatang` ผู้เรียกเดิมต้องแปลง 10050 สตางค์เป็น 100.50 บาทก่อนส่ง ระบบยังเก็บหลักฐานและคำนวณ fingerprint จากสตางค์จำนวนเต็มเพื่อให้คำขอเดิมใช้คีย์ซ้ำได้

## ส่งต่องาน FEAT-12 จาก [PR #42](https://github.com/najaroenx/blockchain-reward-platform-be/pull/42)

แอดมินระบบเลือกร้าน ระบุยอด และยืนยันครั้งเดียว ไม่มีผู้อนุมัติรอบสอง ใช้ตารางนี้เป็นจุดเริ่มต้นเมื่อแก้ flow เติม THB ส่วน checkout และ webhook ในแผนเดิมเป็นประวัติ

| การ์ด | ความรับผิดชอบ | จุดเริ่มอ่านโค้ด |
|---|---|---|
| [BE-0802 · #228](https://github.com/najaroenx/blockchain-reward-platform/issues/228) | Auth กลางตรวจ PLATFORM_ADMIN ก่อนสร้างหรือ replay คำสั่ง POST /v1/deposits เก็บผู้ทำรายการ ร้าน ยอด เวลา และเลขอ้างอิง สถานะ CONFIRMED หมายถึงแอดมินยืนยันแล้ว | [API](../apps/api/src/deposits/infrastructure/postgres-deposit.repository.ts) · [ขอบเขตคีย์](../apps/api/src/idempotency/idempotency-scope.ts) · migrations 0031, 0034, 0035 |
| [BE-0803 · #237](https://github.com/najaroenx/blockchain-reward-platform/issues/237) | ตรวจใบยืนยันเมื่อ commit เก็บผลแยกจากอายุคีย์ พักรายการผิดปกติและประวัติ PSP หรือ mock ตรวจหารายการตกค้างเมื่อ Worker เริ่มใหม่ | [Migration 0036](../libs/database/src/migrations/1732600000036-DepositVerification.ts) · [ตัวสร้างคิวเพียงจุดเดียว](../apps/worker/src/thb-mint/deposit-reconciler.ts) |
| [BE-0804 · #247](https://github.com/najaroenx/blockchain-reward-platform/issues/247) | จอง thb_mint พร้อม operation, step และ outbox ตรวจ wallet LIVE ของร้าน บันทึกธุรกรรมที่เซ็นแล้วก่อนส่ง รอ finality จึงลงบัญชีร้านกับ ISSUANCE และเปลี่ยนเป็น MINTED | [Migration 0037](../libs/database/src/migrations/1732600000037-ManualMintReservation.ts) · [Worker](../apps/worker/src/thb-mint/prepare-thb-mint.ts) · [Indexer](../apps/indexer/src/projector/thb-mint.ts) |

### ก่อนทำงานต่อ

- หากยอดยังไม่เข้า ให้เริ่มจาก depositId ตรวจ verification.rejection แล้วตาม operation และ tx_hash ด้วย [คู่มือตรวจคิว](thb-deposits.md#verification-and-recovery) หากสถานะเป็น CHAIN_REVERTED ให้เก็บหลักฐานและการจองเดิมไว้ตรวจสอบ สถานะนี้หมายถึงธุรกรรม Mint ล้มเหลว
- [PR #45](https://github.com/najaroenx/blockchain-reward-platform-be/pull/45) เป็นฐานของ Worker รุ่นก่อน โค้ดที่ปรับแล้วอยู่ใน #42 ระวังการนำเงื่อนไข psp_webhook หรือ isMinter() จากรุ่นนั้นกลับมา
- [วิธีเปิด Sandbox และทดสอบ](thb-deposits.md#sandbox-minting) ใช้ migrations ถึง 0037 และส่งค่าเปิดใช้งานให้ Worker กับ Indexer แยกกัน การทดสอบใช้ binary ของ branch นี้บน image ชั่วคราว ต้องรวม binary, migrations และค่าเริ่มระบบใน image รอบถัดไปก่อนใช้งาน
- [ขอบเขตและผลตรวจรับราย Sprint](feat-12-todo.md) · [SQL acceptance](../apps/api/test/sql/feat12_acceptance.sql) · [ทดสอบตั้งแต่ login ถึง ledger](../apps/worker/test/thb-mint-chain.e2e-spec.ts)

## ประวัติการเปลี่ยนแปลง

## 21 ธ.ค. 2026 · BE-0804 ออก THB ตามคำยืนยันของแอดมิน

ทดสอบบน Besu chain 235 ของ Sandbox `95562169760e` แล้ว สัญญาตรงกับ `a07b11b` ใช้ owner เป็นผู้เซ็นและส่ง Transfer จาก address ศูนย์ แยก ABI สำหรับ Sandbox ออกจากชุด `1dc42d5` ที่ใช้ MINTER_ROLE

Migration 0037 ป้องกันการจองที่ไม่มีหลักฐานและการเปลี่ยนเป็น MINTED ก่อนมีผลบน chain รองรับงานที่เข้าคิวจาก BE-0803 แต่ยังไม่ได้เซ็น Worker และ Indexer ใช้ [การตั้งค่าแยกกัน](thb-deposits.md#sandbox-minting) และปิดการออก THB ไว้โดยค่าเริ่มต้น

## 21 ธ.ค. 2026 · BE-0803 ตรวจหลักฐานและกู้คิว

Migration 0036 ตรวจใบยืนยันของ #228 กับรายการฝาก เก็บผลใน `deposit_verification` และแสดงหลักฐานผ่าน GET เฉพาะแอดมินระบบ หากไม่พบใบยืนยันเดิม ระบบพักรายการไว้แม้สถานะยังเป็น CONFIRMED รายการ PSP และ mock เดิมอ่านย้อนหลังได้

Worker สร้าง operation, step และ outbox ในธุรกรรมเดียว ดู [วิธีตรวจคิว](thb-deposits.md#verification-and-recovery) งาน #247 ต้องใช้คิวนี้และตรวจผลก่อนจอง mint การเซ็น ส่งธุรกรรม และบันทึกยอดยังไม่เปิดใช้

## 21 ธ.ค. 2026 · ให้แอดมินเติม THB ให้ร้านค้า

**สถานะ** ปรับ GitHub ทั้งสามใบแล้ว เก็บข้อความเดิมไว้ในส่วนประวัติ พัฒนา API และ migration 0035 สำหรับ Sprint 5 ในเครื่องแล้ว Worker ยังเป็นงานของ Sprint 7

ทีมจะไม่เชื่อม Payment Gateway หรือ PSP จริงในขอบเขตนี้ แอดมินระบบเลือกร้าน ระบุยอด และยืนยันเองครั้งเดียว ร้านไม่ต้องส่งคำขอและไม่มีผู้อนุมัติคนที่สอง ข้อนี้ใช้แทนขั้นตอน checkout และ webhook ของ `backoffice-dev-packs (2).html#feat-12` ส่วนการแปลงหน่วย การป้องกันรายการซ้ำ การ mint และการลงบัญชียังอิง FEAT-12

| เรื่อง | เดิมตาม HTML | ขอบเขตการเติมโดยแอดมิน |
|---|---|---|
| ผู้ดำเนินการ | ร้านค้าเปิด checkout และ PSP แจ้งผล | แอดมินที่ได้รับสิทธิ์ระบุร้านและยอด ระบบบันทึกผู้ดำเนินการจาก session |
| หลักฐาน | ลายเซ็นและ event จาก PSP | บันทึกผู้ดำเนินการ ผู้รับ จำนวน เวลา และเลขอ้างอิงที่ตรวจสอบย้อนหลังได้ |
| การยืนยัน | PENDING_PAYMENT รอ charge.complete | CONFIRMED เมื่อมีหลักฐานแอดมินครบตามนโยบาย ห้ามยืนยันด้วย webhook จำลอง |
| การให้เครดิต | Worker ส่งธุรกรรมและ Indexer รอ finality | คงขั้นตอนเดิม แอดมินไม่แก้ยอดคงเหลือโดยตรงและไม่ต้องถือกุญแจของผู้ mint |

### ผลต่อการ์ด

- [BE-0802 #228](https://github.com/najaroenx/blockchain-reward-platform/issues/228) เปลี่ยนเกณฑ์ตรวจรับเป็นการเติมโดยผู้มีสิทธิ์ ตัดข้อบังคับให้คืน paymentUrl และการเชื่อมผู้ให้บริการจริงออกจากเส้นทางนี้
- [BE-0803 #237](https://github.com/najaroenx/blockchain-reward-platform/issues/237) เปลี่ยนจาก webhook และ HMAC เป็นการตรวจหลักฐานอัตโนมัติ ป้องกันรายการซ้ำและติดตามงานค้าง
- [BE-0804 #247](https://github.com/najaroenx/blockchain-reward-platform/issues/247) เปลี่ยนที่มาของหลักฐานก่อนเซ็น ตรวจยอดและเจ้าของเดิม คงการ mint ครั้งเดียวและลง ledger หลัง finality

### การรองรับข้อมูลเดิม

เก็บประวัติเดิมตามแหล่งที่มา ห้ามแปลงรายการ mock หรือรายการรอจ่ายเดิมเป็นการอนุมัติของแอดมินโดยอัตโนมัติ กำหนดวิธีปิดรับคำขอใหม่จากร้านโดยยังอ่านประวัติเดิมได้ หากต้องถอยรุ่น ให้หยุดรับรายการ manual ใหม่และตรวจงานค้างก่อนเปลี่ยน Worker เพื่อป้องกันการออกยอดซ้ำ

### สิ่งที่ยังต้องกำหนดก่อนใช้งานจริง

- การเติมเป็นการรับรองเงินที่ได้รับนอกระบบ หรือเป็นเครดิตที่แพลตฟอร์มจัดสรร หากเป็นเครดิตต้องกำหนดที่มาของยอดและวิธีลงบัญชีก่อนนำกฎการฝากเงินบาทมาใช้
- รูปแบบหลักฐานอ้างอิง วงเงินต่อครั้งและต่อวัน รวมถึงวิธีแก้รายการผิดหลัง mint ค่า 20–50,000 บาทใน HTML เป็นค่าเบื้องต้นของการฝากเดิม
- นโยบายเปิดบัญชีแอดมินสำหรับสภาพแวดล้อมจริง ดู [แผนตรวจรับทั้งสาม Issue](feat-12-todo.md)


### BE-0802 · สิ่งที่เปลี่ยนในโค้ด

- เพิ่ม POST /api/v1/auth/platform/login และคำสั่ง seed:platform-admin สำหรับ development บัญชีแอดมินใช้ access token ตามอายุที่ตั้งไว้ ต้องเข้าสู่ระบบใหม่เมื่อหมดอายุ
- POST /v1/deposits และ /api/v1/deposits รับ merchantId กับ amountSatang เฉพาะ PLATFORM_ADMIN และบันทึก confirmed_by พร้อม confirmed_at ใช้ depositId เป็นเลขอ้างอิงของรายการ
- ย้ายการกันคำขอซ้ำไปใช้ IdempotencyService ร่วม ถอด mock PSP และเส้นทาง webhook จำลอง GET ยังคงอ่านรายการเดิมของร้านได้
- การเปิดใช้ต้องติดตั้ง migration 0035 ก่อนเริ่ม API ใหม่ การย้อน migration จะถูกปฏิเสธหากมีบัญชีแอดมินอยู่ เพื่อรักษาประวัติ
- [วิธีทดสอบ API](thb-deposits.md)
