# FEAT-12 · แอดมินระบบเติม THB ให้ร้านค้า

[Changelog](feat-12-changelog.md) · [Sprint 5](#deposit-api) · [Sprint 6](#payment-webhook) · [Sprint 7](#mint-worker)

**แอดมินระบบเลือกร้าน ระบุยอด และยืนยันครั้งเดียว** ระบบบันทึก CONFIRMED แล้วตรวจหลักฐานและสร้างงานอัตโนมัติ ร้านเห็น MINTED หลัง finality และบันทึกบัญชี ไม่มี checkout หรือ webhook ของ PSP และไม่มีขั้นอนุมัติซ้ำ

## สถานะในเครื่อง

- [การล็อกอินและการเติมโดยแอดมิน](thb-deposits.md) ใช้ PLATFORM_ADMIN กับ session ของระบบเดิม เก็บเฉพาะรหัสผ่านแบบแฮชในฐานข้อมูล
- [Migration 0035](../libs/database/src/migrations/1732600000035-ManualDeposits.ts) บังคับหลักฐานแอดมินสำหรับรายการ manual เก็บข้อบังคับ webhook สำหรับรายการเดิมแยกกัน
- [Worker #45](https://github.com/najaroenx/blockchain-reward-platform-be/blob/a6c5d9e/apps/worker/src/thb-mint/prepare-thb-mint.ts#L18) ยังผูกกับ psp_webhook และ signature_ok รายการ manual จะยังไม่ออก THB อัตโนมัติจนกว่าจะปรับ BE-0804

<a id="deposit-api"></a>

### แนวทางต่อยอด PR #42 ให้เข้ากับโค้ดเดิม

| ส่วน | ใช้ของเดิม | ปรับเฉพาะจุด |
|---|---|---|
| HTTP | [ตัวอย่าง CreateListingController](../apps/api/src/listings/presentation/create-listing.controller.ts), BearerAuthGuard, CurrentAuthContext และ DTO ของ NestJS | แยกคำสั่งเติมเงินของแอดมินจาก GET ของร้าน ให้ controller รับข้อมูลและส่งผล HTTP |
| สิทธิ์ | [AuthService](../apps/api/src/auth/application/auth.service.ts) และ session store | ตรวจบทบาทและ session ก่อนอ่านผล replay ทุกครั้ง แยกผู้ทำรายการออกจาก merchantId ผู้รับ |
| จำนวนเงิน | [amountSatangSchema และ satangToBase](../apps/api/src/deposits/domain/deposit.ts) กับวงเงินที่ตั้งค่าไว้ | คำนวณยอดจากสตางค์ครั้งเดียว ไม่รับ amountBase จากผู้เรียก |
| ป้องกันคำขอซ้ำ | [prepareIdempotency](../apps/api/src/idempotency/idempotency-request.ts) และ [IdempotencyService.execute](../apps/api/src/idempotency/idempotency.service.ts) | ใช้ scope ของผู้ทำรายการและคำสั่ง ใส่ร้านและยอดใน fingerprint เพื่อให้ key เดิมที่เปลี่ยนร้านได้ 409 เพิ่มการบันทึก depositId ที่ entity มีอยู่แล้วโดยคงพฤติกรรม operationId ของผู้ใช้อื่น |
| ฐานข้อมูล | [PostgresDepositRepository](../apps/api/src/deposits/infrastructure/postgres-deposit.repository.ts) และ EntityManager ที่ได้จาก execute | ให้การตรวจสิทธิ์ จองคีย์ ตรวจโควตา สร้างรายการ บันทึกหลักฐาน และเก็บผลอยู่ใน transaction เดียว หลีกเลี่ยง transaction ซ้อน |
| Regression | [HTTP tests เดิม](../apps/api/test/deposits.e2e-spec.ts) และชุดทดสอบของผู้เรียก service ร่วม | ตรวจคำสั่งพร้อมกัน การย้อนธุรกรรม การอ่านประวัติเดิม และผล replay ของฟีเจอร์อื่นที่ใช้ operationId |

ย้ายผู้เรียกไปใช้คำสั่งใหม่ก่อนถอดเส้นทางสร้างยอดจาก mock เก็บตัวอ่านข้อมูลเดิมไว้ ไม่เพิ่ม abstraction กลางสำหรับกฎเฉพาะของการฝาก

## Sprint 5 · [BE-0802 · แอดมินระบบเติม THB ให้ร้านค้าในครั้งเดียว](https://github.com/najaroenx/blockchain-reward-platform/issues/228)

### ผลลัพธ์ที่ต้องการ

แอดมินระบบเลือกร้าน ระบุยอด และกดยืนยันครั้งเดียว ร้านค้าไม่ต้องเปิดคำขอ ระบบบันทึกคำสั่งและหลักฐานเป็น CONFIRMED เมื่อบันทึกสำเร็จ ส่วนการออก THB และลงบัญชีอยู่ใน #247

### ขอบเขต Sprint 5

- ตรวจตัวตนและสิทธิ์เติมเงินของแอดมินระบบจาก session ฝั่ง server แยกจาก MERCHANT_ADMIN ห้ามรับผู้ดำเนินการจาก request body ตรวจว่าร้านเป้าหมายมีอยู่และรับการเติมได้
- ใช้จำนวนสตางค์เป็นสตริงจำนวนเต็มบวก แปลงเป็นหน่วยฐานด้วยตัวคูณ 10^16 ตรวจวงเงินที่ตั้งค่าได้ ค่าเดิม 20–50,000 บาทยังเป็นค่าชั่วคราว
- บันทึกผู้ดำเนินการ ร้าน ยอด เวลา และเลขอ้างอิงสำหรับตรวจย้อนหลัง พร้อมผลลัพธ์ของ Idempotency-Key ใน transaction เดียว เก็บข้อมูลต้นทางที่จำเป็นตั้งแต่ Sprint 5 เพื่อให้ #237 ตรวจต่อได้
- คืนรหัสรายการ ยอด และสถานะให้ผู้เรียก ตรวจสิทธิ์การอ่านประวัติตามเจ้าของร้าน คงการอ่านประวัติเดิม แยกการสร้างรายการโดยแอดมินจากสิทธิ์ของร้านใน [PR #42](https://github.com/najaroenx/blockchain-reward-platform-be/pull/42)
- ปรับ schema ด้วย migration ใหม่ให้รับหลักฐาน manual แทนข้อบังคับ webhook_id สำหรับรายการประเภทนี้ ห้ามสร้าง psp_webhook จำลองหรือเปิดช่องให้ยืนยันโดยไม่มีหลักฐาน

### เกณฑ์ตรวจรับ

- [x] แอดมินที่มีสิทธิ์เติม 100.50 บาทให้ร้านที่เลือก ได้หนึ่งรายการ CONFIRMED ยอด 10050 สตางค์ ไม่มี checkout, paymentUrl, PENDING_PAYMENT หรือการเรียก PSP
- [x] ผู้ไม่มี session ถูกปฏิเสธ ผู้ดูแลร้านและผู้ไม่มีสิทธิ์เติมให้ตัวเองหรือร้านอื่นไม่ได้ ร้านหนึ่งอ่านประวัติอีกร้านไม่ได้
- [x] ส่งพร้อมกัน 20 ครั้งด้วย key และข้อมูลเดิมได้รายการเดียว เปลี่ยนร้านหรือยอดด้วย key เดิมถูกปฏิเสธ หากบันทึกหลักฐานล้มเหลวให้ rollback ทั้งชุด
- [x] ตรวจยอดผิดรูปแบบ ขอบเขตวงเงิน ร้านที่ใช้ไม่ได้ และ rate limit คำสั่งนี้ยังไม่เพิ่ม balance หรือเขียน ledger
- [x] อัปเดต OpenAPI, Postman, HTTP tests และ SQL tests ให้ทดสอบผ่านสิทธิ์แอดมินจริงในระบบทดสอบ รวมถึงกรณีไม่มีหลักฐาน

### ขึ้นกับและเรื่องที่ต้องตรวจ

#217 และ #147 เป็นฐานเดิม ยืนยันแหล่งที่มาของยอดกับหลักฐานที่ใช้ก่อนเปิดรับเงินจริง หากต้องถอยรุ่นให้ปิดการสร้างรายการใหม่และรักษาประวัติเดิม

<a id="payment-webhook"></a>

## Sprint 6 · [BE-0803 · ตรวจหลักฐานและป้องกันการเติม THB ซ้ำจากคำสั่งแอดมิน](https://github.com/najaroenx/blockchain-reward-platform/issues/237)

### ผลลัพธ์ที่ต้องการ

ใช้คำสั่งที่แอดมินยืนยันครั้งเดียวใน #228 เป็นแหล่งข้อมูล ระบบตรวจหลักฐานอัตโนมัติและติดตามรายการค้างเพื่อให้ #247 รับงานได้ครั้งเดียว ไม่มีผู้อนุมัติรอบสอง

### ขอบเขต Sprint 6

- ตรวจว่าหลักฐานผูกกับผู้ดำเนินการ ร้าน ยอด เวลา และเลขอ้างอิงของรายการเดียวกัน ตรวจย้อนหลังได้และแก้หลักฐานเดิมไม่ได้
- แยกการส่ง request ซ้ำด้วย Idempotency-Key จากการประมวลผล deposit เดิมซ้ำ ห้ามใช้หลักฐานเดียวกับหลายรายการ
- ตรวจหารายการ CONFIRMED ที่ยังไม่มีงาน mint หลังระบบหยุดหรือเริ่มใหม่ ประสานกับตัวสร้างคิวใน #247 ให้มีผู้สร้างงานเพียงจุดเดียว
- แยกประวัติ PSP และ mock เดิมจากรายการ manual ป้องกันการนำข้อมูลทดสอบไปออก THB จริง ปิดการรับผล PSP สำหรับเส้นทางนี้ งาน webhook และ HMAC เดิมอยู่นอกขอบเขต
- ไม่สร้างยอดโดยตรง การแก้รายการหลัง mint แยกพิจารณาใน BE-0805

### เกณฑ์ตรวจรับ

- [ ] จาก depositId ตรวจสอบผู้ดำเนินการ ร้าน ยอด เวลา และเลขอ้างอิงได้ตามสิทธิ์ โดยไม่ต้องให้ผู้ใช้ยืนยันเพิ่ม
- [ ] ปฏิเสธหลักฐานที่หายไป ไม่ตรงร้าน ไม่ตรงยอด ถูกอ้างซ้ำ หรือเป็น mock ในระบบจริง ไม่ส่งงาน mint และบันทึกสาเหตุให้ตรวจสอบได้
- [ ] ทดสอบคำสั่งซ้ำ ตัวประมวลผลพร้อมกัน และ restart หลัง commit คำสั่ง ต้องไม่มีงานตกหล่นหรือรับงานเดิมสองครั้ง
- [ ] ทดสอบ migration และ regression ของประวัติเดิม แทนเกณฑ์ webhook สำหรับรายการ manual ด้วยกรณีตรวจสิทธิ์ หลักฐาน และการกู้คืนงาน

### ขึ้นกับ

#228 ส่งมอบข้อมูลยืนยันและตัวตนแอดมิน ประสาน #247 เรื่องการจอง mint เมื่อพบงานผิดปกติให้พักรายการพร้อมหลักฐานไว้ตรวจสอบ

<a id="mint-worker"></a>

## Sprint 7 · [BE-0804 · Worker mint THB จากรายการที่แอดมินระบบยืนยัน](https://github.com/najaroenx/blockchain-reward-platform/issues/247)

### ผลลัพธ์ที่ต้องการ

ออก THB หนึ่งครั้งให้กระเป๋าของร้านตามยอดที่แอดมินยืนยันใน #228 และผ่านการตรวจหลักฐานของ #237 ใช้ signer ของระบบที่มีสิทธิ์ตามสัญญา ผู้ดำเนินการใน backoffice ไม่ต้องถือกุญแจ mint

### ขอบเขต Sprint 7

- ปรับ [PR #45](https://github.com/najaroenx/blockchain-reward-platform-be/pull/45) ให้ตรวจหลักฐาน manual ของรายการ CONFIRMED แทนการบังคับ JOIN psp_webhook และ charge.complete ตรวจเจ้าของ wallet LIVE จากฐานข้อมูล ห้ามรับปลายทางที่แอดมินกรอกเอง
- จอง thb_mint เพียงจุดเดียวต่อ deposit สร้าง THB_MINT หนึ่ง operation หนึ่ง step และ outbox thb.mint.v1 กันงานซ้ำทั้งตอนเข้าคิวและก่อนเซ็น
- ตรวจ chain ID, contract, ABI, decimals และสิทธิ์ signer ของ deployment เป้าหมายก่อนใช้งาน เวอร์ชัน 1dc42d5 ใช้ MINTER_ROLE และ Mint ส่วน main ที่ตรวจ a07b11b ใช้ onlyOwner และไม่มี Mint ต้องยืนยันเวอร์ชันก่อนเลือกวิธีตรวจ event
- เรียก mint(address,uint256) ในธุรกรรมเดียว บันทึก raw_tx ก่อน broadcast เมื่อ retry ให้ตรวจธุรกรรมเดิม รอ finality และตรวจหลักฐานบน chain ก่อนลง ledger
- บันทึกเครดิตร้านและเดบิต ISSUANCE เท่ากัน อัปเดต balance และ MINTED ใน transaction เดียว การตีกลับอยู่ใน BE-0805

### เกณฑ์ตรวจรับ

- [ ] ทดสอบตั้งแต่แอดมินยืนยัน 100.50 บาทจนร้านได้ 100500000000000000000 หน่วยฐานเพียงครั้งเดียว ตรวจ tx hash, block และ ledger รวมศูนย์
- [ ] ไม่มีหลักฐาน ยอดผิด ร้านผิด wallet ไม่พร้อม หรือ signer ไม่มีสิทธิ์ ต้องไม่ส่งธุรกรรม
- [ ] ทดสอบ restart หลังเซ็น, RPC timeout, log ซ้ำ และ reorg ก่อน finality ต้องไม่ mint หรือเพิ่มยอดซ้ำ
- [ ] เมื่อ receipt ยืนยัน revert ให้ operation ออกจาก SUBMITTED โดยไม่เพิ่มยอดและเก็บหลักฐานเพื่อกู้คืน
- [ ] ทดสอบ Worker และ Indexer ร่วมกับรายการจาก #228 โดยไม่สร้าง webhook ปลอม รัน SQL acceptance ที่ปรับตามขอบเขตใหม่

### ขึ้นกับ

#228, #237, #160 และ #165 หากต้องหยุด Worker ให้เก็บธุรกรรมที่เซ็นและงานค้างไว้ตรวจสอบก่อนส่งซ้ำ

### 0804.1 · สร้างงานจากรายการที่ยืนยันแล้ว

- [ ] เพิ่มตัวอ่านรายการ CONFIRMED เรียงตาม confirmed_at แล้วตาม id ตัวอย่างใน HTML อ่านรอบละ 20 รายการ กรองงานที่จองแล้วก่อนจำกัดจำนวน เพื่อให้รายการเก่าที่รอ finality ไม่บังรายการใหม่
- [ ] ตรวจแหล่งหลักฐานก่อนเลือกงาน แยกฐานข้อมูลทดสอบกับระบบจริงให้ชัด เพราะ mock ของ #42 เขียน signature_ok=true และ charge.complete เช่นกัน การตรวจสองฟิลด์นี้อย่างเดียวไม่ยืนยันว่าได้รับเงินจริง
- [ ] ล็อกแถวที่เลือกและตรวจสถานะซ้ำ ทดสอบสอง instance แย่งงานเดียวกัน ให้ผู้ชนะสร้างข้อมูลสี่ส่วนด้านล่างใน transaction เดียว หากขั้นใดล้มเหลวให้ rollback ทั้งชุด
- [ ] ปรับ [prepareThbMint](https://github.com/najaroenx/blockchain-reward-platform-be/blob/a6c5d9e/apps/worker/src/thb-mint/prepare-thb-mint.ts) จาก INSERT เป็นอ่านและล็อก thb_mint ที่จองไว้ ตรวจ operation_id, deposit_id, จำนวน และบัญชีผู้รับตรงกันก่อนเซ็น ปรับ fixture ของ #45 ให้สร้างผ่าน queueMint ด้วย

| ตาราง | ค่าที่ต้องเชื่อมถึงกัน | เงื่อนไข |
|---|---|---|
| operation | kind=THB_MINT, subject_id=depositId, status=PENDING | actor_scope ของระบบ เช่น system:minter ตาม HTML ดัชนี uq_mint_inflight กันงานซ้อน |
| thb_mint | deposit_id, operation_id, amount_base, to_account, to_account_id | primary key เป็น deposit_id และ trigger ตรวจสถานะ ยอด ผู้รับ รวมถึง operation ที่อ้างถึง |
| operation_step | operation_id เดียวกัน, step_index=1, name=mint | หนึ่งแถวเท่านั้น ตอนเข้าคิวยังไม่มี raw_tx |
| outbox | operation_id เดียวกัน, topic=thb.mint.v1, payload มี depositId | แจ้งงานหลัง commit ใช้ข้อมูลจากฐานข้อมูลในการเซ็น |

### 0804.2 · ตรวจสิทธิ์ เตรียม และส่งธุรกรรม

1. ใช้ [LocalThbChain](https://github.com/najaroenx/blockchain-reward-platform-be/blob/a6c5d9e/apps/worker/src/thb-mint/local-thb-chain.ts) เฉพาะ local ตาม #45 ซึ่งจำกัด chain 1337 หรือ 31337 ตรวจ runtime hash และ ABI กับ [ITHB](https://github.com/corp-ais/blockchain-coupon-marketplace-loyalty/blob/1dc42d5/contracts/interfaces/ITHB.sol) และ [THB tests](https://github.com/corp-ais/blockchain-coupon-marketplace-loyalty/blob/1dc42d5/test/THB.test.js) ก่อนรัน การใช้ signer นอก local ยังต้องออกแบบตาม deployment เป้าหมาย
2. แยกผู้เรียก API, ผู้เซ็น และผู้รับออกจากกัน แอดมินระบบเป็นผู้ยืนยันรายการ signer ของระบบต้องมีสิทธิ์ mint และผู้รับคือ wallet LIVE ที่ owner_kind กับ owner_id ตรงกับ deposit หากไม่มี wallet ที่ถูกต้องหรือมีหลายใบจนระบุไม่ได้ ให้หยุดก่อนเซ็นและบันทึกสาเหตุ
3. ตรวจยอดจาก amount_base และที่อยู่ปลายทางที่ไม่ใช่ zero address ล็อก signer ที่เปิดใช้งาน ใช้ nonce ที่รองรับทั้ง next_nonce และ pending nonce บันทึก signer_address, nonce, raw_tx, tx_hash พร้อมปรับ next_nonce ใน transaction เดียว
4. หลัง commit ให้ [broadcaster](https://github.com/najaroenx/blockchain-reward-platform-be/blob/a6c5d9e/apps/worker/src/infrastructure/signed-step-broadcaster.ts) ส่งธุรกรรมที่บันทึกไว้ เมื่อต้องส่งซ้ำใช้ raw_tx เดิม สถานะ SUBMITTED ยังไม่ใช่หลักฐานให้เครดิตร้าน

### 0804.3 · ตรวจหลักฐานและลงบัญชี

- [ ] [Projector](https://github.com/najaroenx/blockchain-reward-platform-be/blob/a6c5d9e/apps/indexer/src/projector/thb-mint.ts) ต้องอ่านเฉพาะ event ที่ decode แล้ว ไม่ถูก orphan และยังไม่ applied รอ block_number ไม่เกิน last_block ลบ f_finality_depth(now())
- [ ] สำหรับเวอร์ชัน 1dc42d5 จับคู่ Mint(minter,to,amount) กับ Transfer(0x0,to,value) จาก contract, tx hash และ block hash เดียวกัน ตรวจผู้เซ็น ปลายทาง จำนวน chain ID และ calldata กับ raw_tx และแถวจอง
- [ ] เมื่อครบเงื่อนไข ให้เขียน chain_event, thb_mint, ledger_entry, thb_balance, thb_deposit และสถานะ operation กับ step ใน transaction เดียว หาก ledger ไม่สมดุลต้อง rollback แม้ถึงขั้น commit แล้ว
- [ ] ตรวจผลต่างของบัญชีร้าน MERCHANT_THB เพิ่ม 100500000000000000000 และ ISSUANCE ลดเท่ากัน ผลรวมเป็นศูนย์ ยอด on-chain ของผู้รับเพิ่มเพียงครั้งเดียว GET คืน MINTED โดย mint.operationId, txHash และ mintedBlock ตรงกับหลักฐาน

### 0804.4 · จำลองเหตุขัดข้องและตรวจวิธีกู้คืน

| หยุดหรือเกิดปัญหาที่จุดใด | พฤติกรรมที่ต้องทดสอบ |
|---|---|
| ก่อน commit คิว หรือหลังจองแต่ก่อนเซ็น | กรณีแรกให้รอบถัดไปเลือกใหม่ กรณีหลังให้ทำงานเดิมต่อ ห้ามสร้าง operation ซ้ำ |
| เซ็นแล้วแต่ process หยุดก่อนส่ง | เริ่มใหม่แล้วส่ง raw_tx ที่ commit ไว้ nonce และ hash เดิม |
| RPC timeout หลังส่ง | ตรวจ hash เดิมและ receipt ก่อนตัดสินใจส่งซ้ำ ห้ามสรุปว่า revert จาก timeout |
| receipt ยืนยันการ revert และไม่มี Mint | เพิ่มการตรวจ receipt ให้ operation และ step ไป CHAIN_REVERTED ตามกฎสถานะ เก็บประวัติเดิม ไม่ลง ledger และไม่เปลี่ยน deposit เป็น MINTED |
| ต้องการลองใหม่หลัง revert | เปิดประเด็นนโยบาย retry แยก เพราะแม้ uq_mint_inflight ปล่อยแล้ว primary key ของ thb_mint ยังอยู่ ห้ามลบหลักฐานหรือสร้างงานใหม่วนซ้ำ |
| หลักฐาน Mint กับ Transfer ไม่ครบหรือไม่ตรง | หยุดให้เครดิต แจ้งตรวจและตามอ่าน log ที่ขาด ห้ามสั่ง mint ใหม่เพื่อชดเชย |
| reorg ก่อน finality หรืออ่าน log ช่วงเดิมซ้ำ | ข้าม event ที่ orphaned ติดตามสายหลักใหม่และลง ledger ได้ครั้งเดียว ทดสอบ T31 กับ partial index ปัจจุบัน |

ใช้ [Hardhat E2E ของ #45](https://github.com/najaroenx/blockchain-reward-platform-be/blob/a6c5d9e/apps/worker/test/thb-mint-chain.e2e-spec.ts) เป็นฐาน ตั้ง TEST_THB_RPC_URL, TEST_THB_ARTIFACT และ TEST_POSTGRES_URL ให้ชี้เฉพาะระบบทดสอบ ตรวจผลว่า suite รันจริง เพราะหากไม่มีทั้ง RPC และ artifact ชุดนี้จะถูกข้าม

<details>
<summary>ผลตรวจตาม HTML ก่อนเปลี่ยนขอบเขต · เก็บไว้ใช้อ้างอิงย้อนหลังเท่านั้น</summary>

# FEAT-12 · ฝากเงินบาทและ mint THB

ตรวจเมื่อ 21 ธ.ค. 2026 ใช้หัวข้อ **FEAT-12 · THB Deposit & Mint** ใน `backoffice-dev-packs (2).html#feat-12` เป็นหลัก เทียบกับ [sequence](https://github.com/najaroenx/blockchain-reward-platform/blob/3e48b92/reference/feat-12/diagrams/sequence.mmd), [state](https://github.com/najaroenx/blockchain-reward-platform/blob/3e48b92/reference/feat-12/diagrams/state.mmd) และ [OpenAPI](https://github.com/najaroenx/blockchain-reward-platform/blob/3e48b92/reference/feat-12/api/openapi.yaml) ที่ product repo `3e48b92`

เครื่องหมาย [x] หมายถึงพบในโค้ดของ PR ที่ระบุ ทั้งสอง PR ยังเปิดอยู่และใช้ฐาน `sub/dev` ผลตรวจ Sprint 5 อยู่ในหัวข้อ BE-0802

**ลำดับที่แนะนำ** ให้ทดสอบด้วย PSP จำลองที่ส่ง webhook ลงลายเซ็นได้ เพื่อเดินครบทั้งสามการ์ดโดยไม่ต้องรอผู้ให้บริการจริง การใช้ mock เป็นข้อเสนอสำหรับทดสอบ ส่วน HTML กำหนดให้มี checkout และหลักฐานชำระเงินจาก PSP การต่อระบบรับเงินจริงยังต้องยืนยันกับทีม

| การ์ด | จุดเริ่มอ่าน | ส่งมอบเมื่อ |
|---|---|---|
| BE-0802 | สร้างรายการและตรวจสิทธิ์ | สร้างรายการรอจ่ายและอ่านสถานะได้เฉพาะเจ้าของ |
| BE-0803 | รับหลักฐานและยืนยันยอด | ยืนยันยอดได้ครั้งเดียวและกู้คืน webhook ค้างได้ |
| BE-0804 | จองงานและลงบัญชี | ธุรกรรมเดียวให้เครดิตครั้งเดียวหลัง finality |

## อ่านสถานะจากหลักฐานอะไร

ตัวอย่างเดียวตลอดเอกสารคือร้านฝาก 100.50 บาท ค่าที่ส่งคือ `"10050"` สตางค์ และยอดบน chain คือ `100500000000000000000` หน่วยฐาน สมมติร้านเริ่มที่ศูนย์และไม่มีธุรกรรมอื่น

| จังหวะ | สถานะที่ GET ควรเห็น | หลักฐาน | ยอดในบัญชีร้าน |
|---|---|---|---|
| สร้าง checkout | PENDING_PAYMENT | มี deposit และ provider_ref ยังไม่มี webhook_id | 0 |
| รับ webhook แล้ว รอตรวจผลทางธุรกิจ | PENDING_PAYMENT | มีหลักฐานใน psp_webhook ยังไม่ได้ผูกกับ deposit | 0 |
| ยืนยันยอดแล้ว | CONFIRMED | มี webhook_id และ confirmed_at | 0 |
| สร้างงานแล้ว หรือรอ finality | CONFIRMED | มี thb_mint และ operation_id ส่วน mintedBlock ยังว่าง | 0 ใน DB แม้ chain อาจรวมธุรกรรมแล้ว |
| Indexer บันทึกผลสำเร็จ | MINTED | มี txHash, mintedBlock, mintedAt และ ledger ครบคู่ | 100.50 THB |
| ชำระไม่สำเร็จหรือหมดเวลาก่อนยืนยัน | FAILED หรือ EXPIRED | ไม่มีการยืนยันหรือ mint | 0 |

**ข้อเสนอสำหรับแบ่งงาน** ให้ BE-0803 จบเมื่อยืนยันผลชำระเงิน แล้วให้ BE-0804 เลือกรายการที่พร้อมเข้าคิวตาม `pendingMints()` และ `queueMint()` ในแท็บ Service ของ HTML โดยแยก transaction รับ webhook, ยืนยันยอด, จอง mint และบันทึกผลหลัง finality ออกจากกัน ต้องมีวิธีตามเก็บงานหลัง process หยุดในแต่ละช่วง

| จุดที่ต่างกัน | HTML | โค้ดที่ตรวจ | สิ่งที่ต้องทำก่อนรวม |
|---|---|---|---|
| การจ่ายเงิน | รอผู้ให้บริการแจ้งผล | #42 เปิด mock แล้วยืนยันทันที | เพิ่ม checkout จำลองที่รอ webhook และแยกข้อมูลจำลองจากงานออกเงินจริง |
| การจอง mint | queueMint สร้าง thb_mint พร้อม operation และ outbox | #45 สร้าง thb_mint ใน prepareThbMint | เลือกผู้เขียนจุดเดียว แผนนี้ให้ queueMint เขียนและ Worker อ่านตรวจซ้ำ |
| ชื่อ step | mintTHB | Worker และ Indexer #45 ใช้ mint | ใช้ mint ภายใน backend ทั้งผู้ส่งและผู้รับ พร้อมทดสอบความสอดคล้อง ฟังก์ชันสัญญาเป็น mint(address,uint256) |
| หลักฐานบน chain | แผนภาพแสดง Transfer จาก address ศูนย์ | #45 ตรวจทั้ง Mint และ Transfer | ยืนยันเวอร์ชันสัญญาตามหัวข้อ BE-0804 ก่อนเลือก event |

## Sprint 5 · [BE-0802 #228](https://github.com/najaroenx/blockchain-reward-platform/issues/228) · สร้างรายการฝาก

[PR #42](https://github.com/najaroenx/blockchain-reward-platform-be/pull/42) เปิดอยู่ที่ `6d98ec7` รวมเข้า branch ฐานได้โดยไม่มี conflict ณ เวลาตรวจ

### ผลตรวจก่อนเริ่มงาน Sprint 5

**พร้อมพัฒนาต่อ ยังปิด #228 ตาม HTML ไม่ได้** ทั้ง [#217](https://github.com/najaroenx/blockchain-reward-platform/issues/217) และ [#147](https://github.com/najaroenx/blockchain-reward-platform/issues/147) ปิดแล้ว จุดที่ขาดคือการสร้าง checkout รอจ่ายผ่าน API ที่เปิดใช้งานตามปกติ

| การตั้งค่า | POST ด้วย key ใหม่และยอดถูกต้อง | หลักฐาน |
|---|---|---|
| ปิด mock ตามค่าเริ่มต้น | 503 PAYMENT_UNAVAILABLE | [module](../apps/api/src/deposits/deposits.module.ts#L22) ส่ง null ให้ [use case](../apps/api/src/deposits/application/use-cases/deposits.use-case.ts#L50) |
| เปิด mock | 201 CONFIRMED และ paymentUrl เป็น null | [mock](../apps/api/src/deposits/infrastructure/mock-deposit-payments.ts#L16) และ [repository](../apps/api/src/deposits/infrastructure/postgres-deposit.repository.ts#L131) เขียนหลักฐานการชำระจำลองทันที |
| ชุดทดสอบ submitPending | 201 PENDING_PAYMENT พร้อม URL ที่กำหนดในเทสต์ | [Jest แทนที่ prepare ชั่วคราว](../apps/api/test/deposits.e2e-spec.ts#L151) จึงยังพิสูจน์การตั้งค่าที่ใช้จริงไม่ได้ |

รันที่ `6d98ec7` บน PostgreSQL 17 ชั่วคราวที่ลง migration ใหม่ ผ่าน unit tests 18/18, HTTP deposit 8/8 และ SQL FEAT-12 42/42 การทดสอบพร้อมกัน 20 คำขอใช้โหมด CONFIRMED การตรวจ Swagger อยู่ใน HTTP suite ยังไม่ได้ validate OpenAPI ทั้งฉบับหรือรัน Postman ซ้ำ และไฟล์ Definition of Done ที่ #228 อ้างถึงคืน 404

**ลำดับลงมือที่เสนอ** เริ่มจากเทสต์ POST ผ่านการตั้งค่ารอจ่ายโดยไม่แทนเมธอดใน Jest แล้วเพิ่ม adapter จำลองที่ใช้เส้นทาง PENDING_PAYMENT เดิมของ repository ตรวจว่าไม่มี psp_webhook, thb_mint หรือ operation สำหรับการฝากนี้ก่อนจ่าย จากนั้นทดสอบ replay และปรับ Postman กับคู่มือให้ตรงกัน การเชื่อม PSP จริงยังต้องยืนยันกับทีมก่อนถือว่าครบข้อกำหนดการรับเงินจริง

### รายการตรวจรับ

- ตรวจสิทธิ์ Merchant ทั้ง POST /v1/deposits และ GET /v1/deposits/{depositId} จำกัดการอ่านเฉพาะเจ้าของ
- ตรวจวงเงินชั่วคราว 20–50,000 บาท แปลงสตางค์ × 10^16 แบบจำนวนเต็ม กันคำขอซ้ำด้วย Idempotency-Key และจำกัด 20 รายการใหม่ต่อร้านต่อ 60 วินาทีโดยค่าเริ่มต้น
- โหมดจำลองปัจจุบันบันทึกหลักฐานพร้อม CONFIRMED ทันทีและคืน paymentUrl เป็น null เมื่อปิด mock ยังไม่มี provider สำหรับสร้างรายการใหม่ จึงได้ 503
- เพิ่มทางทดสอบผ่าน checkout จำลอง ให้ POST คืน 201 พร้อม PENDING_PAYMENT, paymentUrl และเวลาหมดอายุ เก็บ provider_ref เพื่อจับคู่ webhook ห้ามสร้าง mint ตอนนี้
- ทดสอบยิงพร้อมกันด้วย key เดิมได้รายการเดียว และคืน 200 พร้อมข้อมูลเดิมเมื่อ replay แม้สถานะใน GET จะเปลี่ยนแล้ว เปลี่ยนยอดกับ key เดิมได้ 409 แยกสิทธิ์ข้ามร้าน ตรวจ 429 และตรวจว่ารายการหมดอายุรับเงินซ้ำไม่ได้
- เทียบการแปลงสตางค์กับ f_satang_to_base ทั้ง 7 ตัวอย่างใน HTML ตรวจขอบเขตวงเงินแยกจากการแปลง และปฏิเสธการแปลงกลับที่ต้องปัดเศษ
- ปรับ OpenAPI, Postman และคู่มือให้แยกโหมดจำลองยืนยันทันทีกับโหมดรอ webhook ให้ชัด

### 0802.1 · การรับคำขอและสิทธิ์

1. ตรวจ Bearer token และสถานะ session ก่อนเปิดเผยผลเดิม ผู้เรียกใน #42 ต้องเป็น MERCHANT_ADMIN ที่ยังใช้งานได้ ให้หา merchant_id ผ่าน merchant_admin กับ auth_session ห้ามรับเจ้าของจาก body
2. รับเฉพาะ amountSatang เป็นสตริงจำนวนเต็มบวก ไม่มีศูนย์นำหน้า ห้ามลูกค้าส่ง amountBase, wallet, status หรือ provider_ref มาเอง ตรวจวงเงินแบบรวมขอบด้วย BigInt
3. ใช้ scope เดียวกันสำหรับ /v1/deposits และ /api/v1/deposits คีย์อยู่ในขอบเขตร้าน ส่วน fingerprint ของ #42 คำนวณจาก amountSatang โดยไม่มี secret ใน HTML Service ใส่ provider ด้วย หากเพิ่มตัวเลือก provider ให้ทบทวนผลต่อ replay ของคีย์เดิม
4. เมื่อพบคีย์เดิม ให้คืนผลที่บันทึกไว้ก่อนเรียก PSP หรือหักโควตาใหม่ ตรวจสถานะปัจจุบันผ่าน GET เสมอ ตัวอย่างเช่น POST ซ้ำหลัง mint ยังคงคืน checkout เดิม ส่วน GET แสดง MINTED

### 0802.2 · สิ่งที่ต้องเปลี่ยนในโค้ด

| จุดทำงาน | งานและผลที่ต้องสังเกต |
|---|---|
| [DepositPayments](../apps/api/src/deposits/application/ports/deposit-payments.port.ts) และ [module](../apps/api/src/deposits/deposits.module.ts) | เพิ่ม adapter สำหรับทดสอบที่คืน PENDING_PAYMENT, reference, URL แบบ HTTPS และ expiresAt ในอนาคต ใช้ provider ทดสอบที่ฝั่ง webhook รู้จัก ห้ามนำ secret จริงมาใช้ |
| [Use case](../apps/api/src/deposits/application/use-cases/deposits.use-case.ts) | ใช้ reference เดิมเมื่อ retry หาก PSP สร้าง checkout สำเร็จแต่ DB ล้มเหลว ตรวจว่า URL ไม่มี user หรือ password และ reference ไม่ว่าง |
| [Repository](../apps/api/src/deposits/infrastructure/postgres-deposit.repository.ts) | #42 จอง (scope,key) อายุ 72 ชั่วโมง ตรวจ rate limit ภายใต้ lock ต่อร้าน แล้วเรียก prepare ภายใน transaction บันทึก deposit และ response พร้อมกัน ทดสอบ timeout โดยไม่ปล่อย lock ค้าง |
| [GET](../apps/api/src/deposits/presentation/deposits.controller.ts) | ตรวจเจ้าของก่อนอ่าน thb_mint และ deposit_reversal คืน null เมื่อยังไม่มีข้อมูล ตรวจว่า refreshed token ของร้านเดิมยังอ่านได้ |
| เวลาหมดอายุ | GET ปัจจุบันคำนวณ EXPIRED โดยไม่แก้แถวใน DB จึงต้องตรวจ expires_at ซ้ำตอนยืนยันภายใต้ lock กำหนดนโยบาย webhook ที่มาช้าก่อนเปิดใช้งาน |

### 0802.3 · เกณฑ์ทดสอบ HTTP

ใช้ [ชุดทดสอบ deposit](../apps/api/test/deposits.e2e-spec.ts) เป็นฐาน เพิ่มกรณีที่ผ่าน adapter รอจ่ายจริงในสภาพแวดล้อมทดสอบ

| กรณี | คาดหวัง |
|---|---|
| POST ใหม่ด้วย key ยาว 8–255 ตัวอักษร ยอด 2000 หรือ 5000000 สตางค์ | 201 มี depositId, amountSatang, amountBase, status, paymentUrl, expiresAt และไม่มีงาน mint |
| ไม่มี key, key สั้น, ส่งตัวเลข JSON, "02000", "1.50", 1999 หรือ 5000001 สตางค์ | 400 ไม่สร้างรายการ ตรวจความต่างของ error สำหรับวงเงิน ซึ่ง HTML มี AMOUNT_OUT_OF_RANGE ส่วน #42 ใช้ VALIDATION_FAILED |
| session ถูกเพิกถอน หรือ GET ข้ามร้าน | 401 สำหรับ session ที่ใช้ไม่ได้ และ 404 สำหรับรายการของร้านอื่น |
| ส่งพร้อมกัน 20 ครั้งด้วย key เดียวผ่านสองเส้นทาง | 201 หนึ่งครั้ง ที่เหลือ 200 หลังบันทึกผลแล้ว ได้ depositId เดิม และเตรียม checkout เพียงครั้งเดียว |
| key เดิมต่างยอด หรือคีย์ที่ยังไม่มีผลสำเร็จ | 409 แยก IDEMPOTENCY_KEY_REUSED กับ IDEMPOTENCY_KEY_IN_PROGRESS |
| ร้านเดียวกันสร้างรายการใหม่ครั้งที่ 21 ใน 60 วินาทีตามค่าเริ่มต้น | 429 พร้อม Retry-After ไม่เรียก PSP ร้านอื่นและ replay ไม่เสียโควตา |
| ไม่มี adapter, URL ใช้ไม่ได้ หรือบันทึกผลไม่สำเร็จ | ห้ามเหลือ deposit ครึ่งรายการ ตรวจ 503 PAYMENT_UNAVAILABLE สำหรับความผิดพลาดจาก PSP และ retry ด้วย reference เดิม |

## Sprint 6 · [BE-0803 #237](https://github.com/najaroenx/blockchain-reward-platform/issues/237) · ยืนยันการชำระเงิน

[Controller ปัจจุบัน](../apps/api/src/deposits/presentation/psp-webhook.controller.ts) ตอบ 200 คงที่ ยังไม่มีการตรวจหรือบันทึกผล

- รองรับ POST /v1/webhooks/psp/{provider} ให้ตรง OpenAPI ตรวจเส้นทาง /api/v1 ที่มีอยู่ด้วย ตรวจ X-Signature ด้วย HMAC-SHA256 จาก raw bytes ก่อน parse JSON และใช้ timingSafeEqual ถ้าไม่มี secret ของ provider ให้หยุดรับรายการ ห้ามข้ามการตรวจ
- เก็บหลักฐาน psp_webhook แม้ลายเซ็นผิด ตอบ 401 และห้ามนำไปประมวลผล รับ event ถูกต้องหรือซ้ำด้วย 200 หลังบันทึกสำเร็จ กันซ้ำด้วย (provider, provider_event_id)
- จับคู่ provider และ provider_ref ตรวจยอดกับฐานข้อมูล กรณี charge.complete ยอดไม่ตรง ให้บันทึก AMOUNT_MISMATCH คง PENDING_PAYMENT จนหมดอายุ ห้ามแก้ยอดหรือ mint ทดสอบ charge.failed → FAILED และกรณีหมดอายุหรือ event มาช้า
- ทดสอบว่าแก้หลักฐาน webhook ย้อนหลังไม่ได้ ยกเว้น processed_at และห้ามแก้ยอดหลัง CONFIRMED แม้ UPDATE จะไม่เปลี่ยนสถานะ
- เมื่อ charge.complete ถูกต้อง ให้เปลี่ยน PENDING_PAYMENT → CONFIRMED ผูก webhook_id และบันทึก processed_at ใน transaction เดียวกัน ให้ BE-0804 ตามเก็บรายการที่ยืนยันแล้วแต่ยังไม่มีงาน
- ทดสอบส่งซ้ำพร้อมกัน ส่งต่าง event ID สำหรับรายการเดิม และจำลอง transaction ล้มเหลวแล้ว retry ต้องมีงาน mint เพียงหนึ่งงาน ไม่มีงานตกหล่น

### 0803.1 · รับหลักฐานก่อนตอบ PSP

1. ตรวจการตั้งค่าใน [bootstrap](../apps/api/src/main.ts) และ [controller](../apps/api/src/deposits/presentation/psp-webhook.controller.ts) ให้ route นี้อ่าน bytes ก่อน JSON parser โดยไม่เปลี่ยน parser ของ API อื่น เส้นทางตาม HTML รับ omise, scb หรือ kbank ชื่อเหล่านี้เป็นตัวเลือกในสเปก ยังไม่ได้เลือกผู้ให้บริการจริง
2. เลือก secret ตาม provider ตรวจ X-Signature ก่อน parse แล้วตรวจ schema ของ id, type, data.reference และ data.amountSatang แยกการยืนยันผู้ส่งออกจากการตัดสินว่าเงินเข้าถูกยอดหรือไม่
3. บันทึก provider, provider_event_id, raw_body, signature, signature_ok และ event_type ใน psp_webhook ให้ commit ก่อนตอบ 200 จากนั้นให้ตัวประมวลผลอ่านแถว signature_ok ที่ processed_at ยังว่าง ไม่ต้องรอ blockchain
4. คำตอบสำเร็จมี received=true และ duplicate=false สำหรับ event แรก เมื่อรับซ้ำให้ duplicate=true โดยไม่สร้างงานเพิ่ม หาก DB เขียนไม่ได้ให้ตอบข้อผิดพลาดที่ PSP retry ได้ ห้ามตอบว่ารับไว้แล้ว

### 0803.2 · ตารางตัดสินผลหลังรับหลักฐาน

| เหตุการณ์ | ผลที่ต้องได้ | สิ่งที่ต้องตรวจ |
|---|---|---|
| ลายเซ็นผิด | 401 บันทึกหลักฐาน signature_ok=false | ไม่มีงานใน ix_psp_unprocessed ห้ามอัปเดต deposit |
| ลายเซ็นผ่านแต่โครงสร้างผิด | 400 ตาม OpenAPI | ไม่ยืนยันยอด กำหนดวิธีเก็บ raw body ที่อ่าน event ID ไม่ได้ |
| charge.complete พบผู้ให้บริการและ reference ตรง ยอดตรง ยังไม่หมดอายุ | ล็อก deposit แล้วเขียน CONFIRMED, confirmed_at และ webhook_id | เปลี่ยนได้จาก PENDING_PAYMENT ครั้งเดียว ห้ามแก้ผู้รับหรือยอดระหว่างเปลี่ยนสถานะ |
| charge.complete ยอดไม่ตรง | บันทึกผลผิดปกติ ไม่เปลี่ยนยอดหรือสถานะ | ระบุที่เก็บผลและช่องทางแจ้งทีมปฏิบัติการ แยกจาก raw_body ที่แก้ไม่ได้ |
| charge.failed | เปลี่ยนเฉพาะรายการรอจ่ายเป็น FAILED | ห้ามลดสถานะจาก CONFIRMED หรือ MINTED |
| reference ยังไม่พบ | เก็บหลักฐานเพื่อเทียบภายหลัง | แยกกรณี webhook มาก่อน checkout commit จาก reference ผิด กำหนดจำนวน retry และทางตรวจสอบเมื่อเกินกำหนด |
| charge.reverse | ส่งให้ขั้นตอน BE-0805 | ห้ามออกงาน mint ใหม่หรือหักยอดในตัวรับ webhook |
| event ใหม่อ้าง deposit ที่ยืนยันแล้ว | ไม่สร้างการยืนยันซ้ำ | แยกจากการส่ง event ID เดิมซ้ำ บันทึกผลให้ตรวจย้อนหลังได้ |

### 0803.3 · จุดทดสอบที่ต้องผ่านก่อนส่งต่อ

- ส่ง body สองชุดที่ JSON มีความหมายเท่ากันแต่ bytes ต่างกัน ตรวจว่าลายเซ็นใช้ได้เฉพาะชุดที่เซ็น ทดสอบไม่มี secret และ signature ผิดรูปแบบ
- ตรวจกรณีลายเซ็นผิดมาก่อน event ถูกต้องด้วย ID เดียวกัน ดัชนี unique และกฎห้ามแก้หลักฐานอาจทำให้ event จริงถูกมองว่าซ้ำ ต้องกำหนดวิธีแยกหลักฐานที่ไม่ผ่านออกจากการกันซ้ำของ event ที่ยืนยันแล้ว
- ใช้สอง worker ประมวลผล webhook ของ deposit เดียวพร้อมกัน ตรวจเงื่อนไขสถานะและเวลาหลังล็อกแถว ต้องมี webhook_id ที่ใช้ยืนยันเพียงหนึ่งค่า
- หยุด process หลังตอบ 200 แล้วเริ่มใหม่ ต้องอ่านหลักฐานค้างได้ หากล้มระหว่างเปลี่ยนสถานะกับเขียน processed_at ให้ rollback ทั้งคู่ หากยืนยันสำเร็จแล้วแต่ยังไม่ได้เข้าคิว BE-0804 ต้องค้นเจอ
- ทดสอบตรงขอบ expires_at และกรณี PSP ระบุว่าจ่ายก่อนหมดอายุแต่ส่งช้า HTML ยังไม่กำหนดวิธีตัดสินกรณีหลัง เสนอให้พักตรวจและไม่ mint อัตโนมัติ

## Sprint 7 · [BE-0804 #247](https://github.com/najaroenx/blockchain-reward-platform/issues/247) · Worker และ Indexer

[Draft PR #45](https://github.com/najaroenx/blockchain-reward-platform-be/pull/45) ที่ `a6c5d9e` ยัง merge ไม่ได้ การทดสอบ local ของ PR ใช้ข้อมูลยืนยันที่เตรียมไว้

- ยืนยัน chain ID, address, runtime hash, ABI, decimals = 18 และสิทธิ์ signer ของ deployment เป้าหมายก่อนเปิด worker ยังยืนยัน deployment ไม่ได้
  - [เวอร์ชัน 1dc42d5](https://github.com/corp-ais/blockchain-coupon-marketplace-loyalty/blob/1dc42d5/contracts/abstracts/BaseControlledToken.sol#L72) ใช้ MINTER_ROLE และส่ง Mint กับ Transfer จาก address ศูนย์ ตรงกับ PR #45
  - [main ในเครื่อง a07b11b](https://github.com/corp-ais/blockchain-coupon-marketplace-loyalty/blob/a07b11b/contracts/THB.sol#L38) ใช้ onlyOwner และไม่มี Mint การใช้ worker และ projector ชุดนี้กับเวอร์ชันดังกล่าวจะไม่ตรงสัญญา
- Worker local ตรวจ CONFIRMED และหลักฐาน ใช้ยอดจาก DB และ wallet LIVE ของเจ้าของ จอง thb_mint ครั้งเดียวต่อ deposit บันทึก raw_tx ก่อน broadcast ชื่อขั้นใน HTML คือ mintTHB ส่วนฟังก์ชันใน ABI คือ mint(address,uint256) เรียกครั้งเดียว ไม่มีค่าตอบกลับ
- Indexer local จับคู่ Mint และ Transfer ของธุรกรรมเดียวกัน รอ finality แล้วลง ledger เจ้าของ +ยอด และ ISSUANCE −ยอด ปรับ balance และเปลี่ยนเป็น MINTED
- รวมการเปลี่ยนแปลงจาก sub/dev แก้ conflict และตรวจ fixture T31 ที่ใช้ WHERE orphaned_at IS NULL ทดสอบสร้างคิวจากรายการที่ BE-0803 ยืนยันแทน seed
- จัดการ receipt ที่ revert โดยไม่มี Mint ให้ operation ออกจาก SUBMITTED โดยไม่เพิ่มยอด ทดสอบ retry หลัง restart, log ซ้ำ และ reorg ก่อน finality

### 0804.1 · สร้างงานจากรายการที่ยืนยันแล้ว

- เพิ่มตัวอ่านรายการ CONFIRMED เรียงตาม confirmed_at แล้วตาม id ตัวอย่างใน HTML อ่านรอบละ 20 รายการ กรองงานที่จองแล้วก่อนจำกัดจำนวน เพื่อให้รายการเก่าที่รอ finality ไม่บังรายการใหม่
- ตรวจแหล่งหลักฐานก่อนเลือกงาน แยกฐานข้อมูลทดสอบกับระบบจริงให้ชัด เพราะ mock ของ #42 เขียน signature_ok=true และ charge.complete เช่นกัน การตรวจสองฟิลด์นี้อย่างเดียวไม่ยืนยันว่าได้รับเงินจริง
- ล็อกแถวที่เลือกและตรวจสถานะซ้ำ ทดสอบสอง instance แย่งงานเดียวกัน ให้ผู้ชนะสร้างข้อมูลสี่ส่วนด้านล่างใน transaction เดียว หากขั้นใดล้มเหลวให้ rollback ทั้งชุด
- ปรับ [prepareThbMint](https://github.com/najaroenx/blockchain-reward-platform-be/blob/a6c5d9e/apps/worker/src/thb-mint/prepare-thb-mint.ts) จาก INSERT เป็นอ่านและล็อก thb_mint ที่จองไว้ ตรวจ operation_id, deposit_id, จำนวน และบัญชีผู้รับตรงกันก่อนเซ็น ปรับ fixture ของ #45 ให้สร้างผ่าน queueMint ด้วย

| ตาราง | ค่าที่ต้องเชื่อมถึงกัน | เงื่อนไข |
|---|---|---|
| operation | kind=THB_MINT, subject_id=depositId, status=PENDING | actor_scope ของระบบ เช่น system:minter ตาม HTML ดัชนี uq_mint_inflight กันงานซ้อน |
| thb_mint | deposit_id, operation_id, amount_base, to_account, to_account_id | primary key เป็น deposit_id และ trigger ตรวจสถานะ ยอด ผู้รับ รวมถึง operation ที่อ้างถึง |
| operation_step | operation_id เดียวกัน, step_index=1, name=mint | หนึ่งแถวเท่านั้น ตอนเข้าคิวยังไม่มี raw_tx |
| outbox | operation_id เดียวกัน, topic=thb.mint.v1, payload มี depositId | แจ้งงานหลัง commit ใช้ข้อมูลจากฐานข้อมูลในการเซ็น |

### 0804.2 · ตรวจสิทธิ์ เตรียม และส่งธุรกรรม

1. ใช้ [LocalThbChain](https://github.com/najaroenx/blockchain-reward-platform-be/blob/a6c5d9e/apps/worker/src/thb-mint/local-thb-chain.ts) เฉพาะ local ตาม #45 ซึ่งจำกัด chain 1337 หรือ 31337 ตรวจ runtime hash และ ABI กับ [ITHB](https://github.com/corp-ais/blockchain-coupon-marketplace-loyalty/blob/1dc42d5/contracts/interfaces/ITHB.sol) และ [THB tests](https://github.com/corp-ais/blockchain-coupon-marketplace-loyalty/blob/1dc42d5/test/THB.test.js) ก่อนรัน การใช้ signer นอก local ยังต้องออกแบบตาม deployment เป้าหมาย
2. แยกผู้เรียก API, ผู้เซ็น และผู้รับออกจากกัน ผู้ดูแลร้านเป็นผู้ขอฝาก signer ของระบบต้องมีสิทธิ์ mint และผู้รับคือ wallet LIVE ที่ owner_kind กับ owner_id ตรงกับ deposit หากไม่มี wallet ที่ถูกต้องหรือมีหลายใบจนระบุไม่ได้ ให้หยุดก่อนเซ็นและบันทึกสาเหตุ
3. ตรวจยอดจาก amount_base และที่อยู่ปลายทางที่ไม่ใช่ zero address ล็อก signer ที่เปิดใช้งาน ใช้ nonce ที่รองรับทั้ง next_nonce และ pending nonce บันทึก signer_address, nonce, raw_tx, tx_hash พร้อมปรับ next_nonce ใน transaction เดียว
4. หลัง commit ให้ [broadcaster](https://github.com/najaroenx/blockchain-reward-platform-be/blob/a6c5d9e/apps/worker/src/infrastructure/signed-step-broadcaster.ts) ส่งธุรกรรมที่บันทึกไว้ เมื่อต้องส่งซ้ำใช้ raw_tx เดิม สถานะ SUBMITTED ยังไม่ใช่หลักฐานให้เครดิตร้าน

### 0804.3 · ตรวจหลักฐานและลงบัญชี

- [Projector](https://github.com/najaroenx/blockchain-reward-platform-be/blob/a6c5d9e/apps/indexer/src/projector/thb-mint.ts) ต้องอ่านเฉพาะ event ที่ decode แล้ว ไม่ถูก orphan และยังไม่ applied รอ block_number ไม่เกิน last_block ลบ f_finality_depth(now())
- สำหรับเวอร์ชัน 1dc42d5 จับคู่ Mint(minter,to,amount) กับ Transfer(0x0,to,value) จาก contract, tx hash และ block hash เดียวกัน ตรวจผู้เซ็น ปลายทาง จำนวน chain ID และ calldata กับ raw_tx และแถวจอง
- เมื่อครบเงื่อนไข ให้เขียน chain_event, thb_mint, ledger_entry, thb_balance, thb_deposit และสถานะ operation กับ step ใน transaction เดียว หาก ledger ไม่สมดุลต้อง rollback แม้ถึงขั้น commit แล้ว
- ตรวจผลต่างของบัญชีร้าน MERCHANT_THB เพิ่ม 100500000000000000000 และ ISSUANCE ลดเท่ากัน ผลรวมเป็นศูนย์ ยอด on-chain ของผู้รับเพิ่มเพียงครั้งเดียว GET คืน MINTED โดย mint.operationId, txHash และ mintedBlock ตรงกับหลักฐาน

### 0804.4 · จำลองเหตุขัดข้องและตรวจวิธีกู้คืน

| หยุดหรือเกิดปัญหาที่จุดใด | พฤติกรรมที่ต้องทดสอบ |
|---|---|
| ก่อน commit คิว หรือหลังจองแต่ก่อนเซ็น | กรณีแรกให้รอบถัดไปเลือกใหม่ กรณีหลังให้ทำงานเดิมต่อ ห้ามสร้าง operation ซ้ำ |
| เซ็นแล้วแต่ process หยุดก่อนส่ง | เริ่มใหม่แล้วส่ง raw_tx ที่ commit ไว้ nonce และ hash เดิม |
| RPC timeout หลังส่ง | ตรวจ hash เดิมและ receipt ก่อนตัดสินใจส่งซ้ำ ห้ามสรุปว่า revert จาก timeout |
| receipt ยืนยันการ revert และไม่มี Mint | เพิ่มการตรวจ receipt ให้ operation และ step ไป CHAIN_REVERTED ตามกฎสถานะ เก็บประวัติเดิม ไม่ลง ledger และไม่เปลี่ยน deposit เป็น MINTED |
| ต้องการลองใหม่หลัง revert | เปิดประเด็นนโยบาย retry แยก เพราะแม้ uq_mint_inflight ปล่อยแล้ว primary key ของ thb_mint ยังอยู่ ห้ามลบหลักฐานหรือสร้างงานใหม่วนซ้ำ |
| หลักฐาน Mint กับ Transfer ไม่ครบหรือไม่ตรง | หยุดให้เครดิต แจ้งตรวจและตามอ่าน log ที่ขาด ห้ามสั่ง mint ใหม่เพื่อชดเชย |
| reorg ก่อน finality หรืออ่าน log ช่วงเดิมซ้ำ | ข้าม event ที่ orphaned ติดตามสายหลักใหม่และลง ledger ได้ครั้งเดียว ทดสอบ T31 กับ partial index ปัจจุบัน |

ใช้ [Hardhat E2E ของ #45](https://github.com/najaroenx/blockchain-reward-platform-be/blob/a6c5d9e/apps/worker/test/thb-mint-chain.e2e-spec.ts) เป็นฐาน ตั้ง TEST_THB_RPC_URL, TEST_THB_ARTIFACT และ TEST_POSTGRES_URL ให้ชี้เฉพาะระบบทดสอบ ตรวจผลว่า suite รันจริง เพราะหากไม่มีทั้ง RPC และ artifact ชุดนี้จะถูกข้าม

## เกณฑ์จบทั้งสามการ์ด

- ทดสอบฝาก 100.50 บาท (10050 สตางค์) ผ่าน HTTP → PENDING_PAYMENT → webhook ที่เซ็นถูกต้อง → CONFIRMED → worker → finality → GET เห็น MINTED ยอด 100500000000000000000 หน่วยฐาน
- ยืนยันหนึ่ง deposit หนึ่ง mint และ ledger สองแถวรวมศูนย์ แม้ส่ง webhook ซ้ำหรืออ่าน log ซ้ำ กรณีลายเซ็นผิด ยอดผิด หรือยังไม่จ่ายต้องไม่เพิ่มยอด
- ตรวจยอดจาก DB และ chain หลัง finality โดยตรง เพราะ GET /v1/balance ที่ HTML ระบุยังคืนค่าคงที่ใน [BalanceController](../apps/api/src/purchases/presentation/balance.controller.ts) แยกติดตามเจ้าของงาน API นี้
- รัน API integration, Worker/Indexer E2E และ [SQL acceptance ของ backend](../apps/api/test/sql/feat12_acceptance.sql) หลังรวมโค้ด แนบผลกับ PR

## เทียบชุดตรวจในแท็บ Tests ของ HTML

HTML รายงานผ่าน 34 ข้อ (T1–T33 และ T12b) ชุด backend มี 42 ข้อ เพิ่ม T7b, T7c, T10b, T15b, T16b, T16c, T22b และ T23b ตรวจ Sprint 5 แล้วผ่านครบทั้ง 42 ข้อใน backend

| งาน | กรณีจาก HTML | สิ่งที่ต้องตรวจ |
|---|---|---|
| BE-0802 | T4–T6 | แปลงหน่วยตรงกันและ provider_ref ไม่ซ้ำ |
| BE-0803 | T1–T3, T7, T15, T32 | หลักฐานแก้ไม่ได้ ยืนยันด้วย webhook ที่ผ่านเท่านั้น ล็อกยอดหลังยืนยัน |
| BE-0804 | T8–T14 รวม T12b, T16–T20, T27–T31, T33 | ยอดและเจ้าของตรง กัน mint ซ้ำทั้งด้วยสถานะและ primary key ตรวจ raw_tx, outbox, log ซ้ำ และ ledger |
| BE-0805 | T21–T26 | รันตรวจการตีกลับร่วมด้วยเมื่อทดสอบทั้งชุด แยกการพัฒนาจากสามการ์ดนี้ |

## เรื่องที่ HTML ยังเปิดไว้

- ตอนนี้ mint เต็มยอดฝาก โดย platform รับค่าธรรมเนียม PSP นอก ledger นี้ รอยืนยันนโยบายค่าธรรมเนียมและเพดานรายวัน
- ยังต้องกำหนดวิธีแจ้งแอดมินเมื่อยอดชำระไม่ตรง และขั้นตอนจัดการ MANUAL_REVIEW หลังตีกลับ

การตีกลับหลัง mint อยู่ใน BE-0805 ส่วนวงเงินถาวรรอ BE-0892

</details>
