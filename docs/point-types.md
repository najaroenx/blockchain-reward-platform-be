# Local point token lifecycle

Use the standard PointTokenFactory v3 built from [af87d7e](https://github.com/subtawe/blockchain_point_loyalty/tree/af87d7e05cf73bd457d11ac04796d52b233da6fb). The local integration tests deploy fresh contracts. No shared network, proxy or production deployment has been verified. Leave all three feature flags off outside the local environment.

## Run locally

1. Run `npm run migration:run` against a disposable PostgreSQL database. Migration 0041 permits both point event names. A rollback requires a database without these events.
2. Deploy the standard Factory on a local Hardhat node. Use chain 31337 or 1337. Record the deployment block number and hash. Check the deployed code against `pointFactoryRuntimeHash` and register its lowercase owner in the enabled `signer` table. This signer owns the new Token. The merchant's live wallet authorizes admission.
3. Set `POINT_RPC_URL`, `POINT_CHAIN_ID` and `POINT_FACTORY_ADDRESS` for the Worker and Indexer. Set `POINT_DEPLOY_ENABLED=true` and `POINT_LOCAL_PRIVATE_KEY` only on the local Worker. Keep signer secrets out of the API and Indexer.
4. Start the Indexer with `INDEXER_POINT_TYPES_ENABLED=true`, matching `RPC_URL` and `CHAIN_ID`, and the Factory deployment anchor in `INDEXER_START_BLOCK` and `INDEXER_START_BLOCK_HASH`. For a dedicated fresh database use the Factory for `INDEXER_CONTRACT_ADDRESS` and leave `INDEXER_CONTRACT_ABI` unset. Preserve the existing cursor and anchor if already tracking another contract on this chain.
5. Enable `POINT_TYPE_ADMISSION_ENABLED=true` on the API. An active merchant administrator can POST to `/api/v1/point-types` with a bearer token and an Idempotency-Key. New requests require business settings. Existing one-step requests keep their original workflow. Reusing an existing key with the same body returns the original result.

```json
{"name":"Journey","symbol":"JNY","decimals":18,"business":{"model":2,"lotPolicy":"FEFO_ONLY"}}
```

## Automatic configuration

Follow the Location header to track both steps. The Worker uses the verified owner signer for both transactions. The Indexer finalizes deployment before the Worker signs the configuration. The operation stays SUBMITTED until the configuration matches the request after finality.

```mermaid
flowchart TD
    A["ร้านส่งชื่อ symbol decimals 18 และ business"] --> B["API บันทึก REQUESTED และ 2 steps ใน operation เดียว"]
    B --> C["Worker ลงนามและส่ง deployPointToken"]
    C --> D{"Indexer ตรวจผล deploy หลัง finality"}
    D -->|revert| E["FAILED และ CHAIN_REVERTED"]
    D -->|TokenDeployed ถูกต้อง| F["บันทึก Token address และปิด step 1"]
    F --> G["Worker ใช้ owner ลงนาม configureBusiness บน Token เดิม"]
    G --> H{"Indexer ตรวจผล configure หลัง finality"}
    H -->|revert ครั้งแรก| I["เก็บ hash และ nonce แล้ว retry เฉพาะ step 2"]
    I --> G
    H -->|revert ซ้ำ| J["MANUAL_REVIEW ยังไม่เปิดใช้"]
    H -->|BusinessConfigured| K{"ข้อมูลบน Token ตรงกับที่ร้านขอหรือไม่"}
    K -->|ตรง| L["LIVE และ operation FINALIZED"]
    K -->|ไม่ตรง| J
```

| Model | Required business fields | Worker ABI encoding |
| --- | --- | --- |
| 1 | programStartAt and programExpireAt in UTC to whole seconds | two uint256 Unix timestamps in seconds |
| 2 | lotPolicy FEFO_ONLY | uint8 0 |
| 3 | lotPolicy USER_SELECT | uint8 1 |
| 4 | lotPolicy FEFO_ONLY or USER_SELECT | uint8 0 or 1 respectively |

The Indexer checks the event and Token getters at the canonical block. Only a matching finalized configuration activates the point type. A mismatch requires review because the Token accepts configuration once. On timeout check the same transaction hash. Migration 0043 records the nonce, hash and block of each finalized configuration revert. The first revert resets only step 2. A second revert or a rejected simulation sends the operation to MANUAL_REVIEW. Do not roll back 0043 while retry history exists. A finalized deployment revert marks the request FAILED.

## Verify

Run each test with a separate fresh migrated database. Start a local Hardhat node from the contract repository. Set `TEST_POINT_RPC_URL=http://127.0.0.1:18545` and `TEST_POINT_FACTORY_ARTIFACT=../blockchain_point_loyalty/artifacts/contracts/pointFactory.sol/PointTokenFactory.json`.

- Set `TEST_POSTGRES_URL` and run `npm run test:e2e:worker -- --runInBand point-deploy-chain`.
- Set `TEST_POINT_INDEXER_POSTGRES_URL` and run `npm run test:e2e:indexer -- --runInBand point-types`.
- Run `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/api/test/sql/feat04_acceptance.sql` and inspect all verdicts.

## Check readiness

Use the same merchant session for `GET /api/v1/point-types`, `GET /api/v1/point-types/{pointTypeId}` and `GET /v1/operations/{operationId}`. An unknown or foreign point type returns 404. Check `readyToIssue` before offering issuance. Model D uses inventory delivery and does not support direct mintLot.

| Creation operation | Point type | configurationStatus | readyToIssue |
| --- | --- | --- | --- |
| SUBMITTED | REQUESTED | NOT_DEPLOYED | false |
| CHAIN_REVERTED | FAILED | NOT_DEPLOYED | false |
| SUBMITTED | REQUESTED | PENDING | false |
| MANUAL_REVIEW | REQUESTED | PENDING or MISMATCH | false |
| FINALIZED | LIVE | VERIFIED | true unless the shared program has expired |
| FINALIZED | RETIRED | VERIFIED | false |

For the full HTTP journey use a fresh local database with `TEST_POSTGRES_URL` equal to `DATABASE_URL`. Set the local API signing key, test RPC, artifact and admission flag as above. Run `npm run test:e2e:api -- --runInBand point-lifecycle` on a separate disposable Hardhat node.

## Retire a point type

An active administrator of the owning merchant can call `POST /api/v1/point-types/{pointTypeId}/retire`. The first successful request locks the LIVE row and records retiredAt. Retries return the same timestamp. Pending and failed requests return 409 POINT_TYPE_NOT_LIVE. Unknown or foreign IDs return 404.

Migration 0042 serializes retirement with inserts and signed transaction writes for mint, mintLot, mintInventory and sendToCustomer. The operation identifies its point type through payload.pointTypeId or subject_id and uses the merchant actor scope. THB and coupon mint operations keep their own authorization.

A queued unsigned step cannot persist signed bytes after retirement. If signing commits first, the signed transaction can still settle. Keep tracking it by hash. Customer balances and their program or lot expiry remain unchanged. This repository has no point issuance Worker yet. A future signer must validate the target token and method against the authorized step before signing. Direct calls by the on-chain owner remain possible.
