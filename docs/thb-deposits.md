# Manual THB deposits in development

Platform admins can create deposits and read their history. Once confirmed, the merchant and amount are fixed. Admin cancellation, reversal, deduction and burn are outside FEAT-12. Historical reversal data remains readable.

Apply migrations to the development database with `npm run migration:run`. Create a platform account once. The seed accepts a password from standard input and stores an Argon2id hash. It refuses non-local databases, non-development environments and changes to existing credentials.

```zsh
read -rs 'admin_password?Local platform password: '
printf '%s\n' "$admin_password" | npm run seed:platform-admin -- loyalty
unset admin_password
```

Use a separate, disposable database when running the [Postman collection](../postman/deposits.postman_collection.json). Each run creates one confirmed deposit. Set `baseUrl`, an active `merchantId`, and private local variables `username` and `password`. Run the full collection so that the access token stays in the current run.

1. POST `/api/v1/auth/platform/login` with username and password. Use the access token as a bearer token. Platform sessions expire with the access token and have no refresh cookie.
2. POST `/v1/deposits` with a fresh `Idempotency-Key` of 8–255 characters and the following JSON.

```json
{"merchantId":"mch_example","amount":"100.50"}
```

Send `amount` as a string in baht with up to two decimal places. The API returns two decimal places on creation, replay and lookup. For example, `"100.5"` and `"100.50"` represent the same amount. Clients migrating from `amountSatang` must convert units before renaming the field. Sending `"10050"` as `amount` means 10,050 baht.

3. Expect HTTP 201 and a CONFIRMED deposit containing the generated depositId, merchantId, amount, amountBase and confirmedAt. The depositId is the manual reference. The authenticated platform administrator is recorded in confirmed_by. This step creates no webhook, mint or ledger entry.
4. Repeat the same request for HTTP 200 and the saved confirmation. A different merchant or amount under the same administrator and key returns 409. The default limits are 20.00 to 50,000.00 THB and 20 new deposits per merchant per rolling minute. A 429 includes Retry-After.
5. GET `/v1/deposits/{depositId}` with a platform token or a token from the recipient merchant. Other merchants get 404. Both deposit routes also accept the `/api/v1` prefix. Merchant tokens cannot create deposits.
6. POST `/api/v1/auth/logout` with the bearer token. The session can no longer read or replay a deposit.

The old PSP mock flag has been removed. Historical deposits retain their original evidence. The mint worker accepts verified manual deposits only. Do not use local demo credentials outside development.

## Authorization

Import `AuthModule` in the feature module. The shared [Roles decorator](../apps/api/src/auth/presentation/decorators/roles.decorator.ts) applies bearer verification and role checks in that order. The deposit controller allows `PLATFORM_ADMIN` on POST and both `PLATFORM_ADMIN` and `MERCHANT_ADMIN` on GET.

For writes and replays, the [session authorizer](../apps/api/src/auth/infrastructure/admin-session-authorizer.ts) checks the live account and session in the transaction before reserving or reading an idempotency key. For reads it resolves the merchant scope in the same transaction as the deposit query. The repository filters by the authorized merchant to keep other merchants' deposits private.

Run HTTP tests with `DATABASE_URL` pointing to an isolated, migrated PostgreSQL database. The deposit suite writes and removes fixtures.

```sh
npm run test:e2e:api -- --runInBand deposits.e2e-spec.ts
```

## Verification and recovery

Run migration 0036 before starting the API and Worker. It checks historical confirmations and preserves the receipt, its scope and request fingerprint independently of the idempotency key. A deferred trigger checks new confirmations at commit. Rollback refuses to discard verification history.

Only platform administrators see `verification` on GET. Compare `operatorId`, `merchantId` and `reference` with the amount and confirmation time on the deposit. A null `rejection` means the receipt passed. A rejection keeps the original deposit status and excludes it from automatic scheduling. Investigate missing receipts, mismatches and duplicate references using the stored receipt. Legacy PSP and mock records remain historical.

The Worker checks at startup, drains batches of up to 100 and waits two seconds when idle. Inspect a deposit with the following parameterized query.

```sql
SELECT d.id, d.status, v.checked_at, v.rejection, o.id AS operation_id, o.status AS operation_status
FROM thb_deposit d
LEFT JOIN deposit_verification v ON v.deposit_id = d.id
LEFT JOIN operation o ON o.subject_id = d.id AND o.kind = 'THB_MINT'
WHERE d.id = $1;
```

The queue reserves `thb_mint` in the same transaction as the operation, step and outbox. Migration 0037 also reserves existing unsigned BE-0803 jobs. A reservation can appear in GET before finality with a null transaction hash and block. Only MINTED represents settled funds. Existing reservations and reverted operations prevent automatic rescheduling.

## Sandbox minting

The tested image is `subtawee/reward-platform-sandbox@sha256:95562169760eba7a8740e0b8abcbf9176525b74fb1c220eb257042fbe29714ec`. Its THB runtime matches the Ownable contract at `a07b11b`. Use the address from the running deployment. The Worker verifies the runtime hash pinned in [@app/contracts](../libs/contracts/src/index.ts), 18 decimals and owner. The original versioned ABI bundle remains available to other callers.

Build all three apps with `npm run build:all` and apply migrations through 0037 before starting them. The published sandbox starts its own older binaries with `env -i`. When packaging this branch, include the compiled migrations and pass the following variables explicitly to the child processes.

| Process | Configuration |
|---|---|
| Both | Use the same DATABASE_URL, RPC_URL, CHAIN_ID=235, THB_CONTRACT_ADDRESS and APP_ENV=development. |
| Worker | Set THB_MINT_ENABLED=true. Use the sandbox owner's local key via THB_MINT_LOCAL_PRIVATE_KEY on loopback, or configure KMS_REGION and the enabled signer row's key_ref. Keep secrets out of source and logs. |
| Indexer | Set INDEXER_THB_MINT_ENABLED=true. Keep the existing Coupon cursor and deployment anchor. On a fresh THB-only database use INDEXER_CONTRACT_ABI=THB and INDEXER_CONTRACT_ADDRESS equal to THB_CONTRACT_ADDRESS. |

The admin never supplies a wallet or signs a transaction. The Worker locks the merchant's LIVE wallet and the signer nonce, saves signed bytes and acknowledges the outbox together. On restart it looks up the saved hash before resending the same bytes. The Indexer matches the canonical receipt and Transfer against the signed call and reservation. After the configured finality depth it credits the merchant, debits ISSUANCE, and finalizes the operation atomically. A final revert leaves the deposit CONFIRMED and records CHAIN_REVERTED with receipt evidence. Preserve the reservation for review.

### Repeat the tests

Use separate disposable databases for different deployment anchors. The reconciler scans every eligible deposit in its database. The Hardhat suite requires a fresh migrated database, the API test signing key and a loopback Hardhat node with the THB artifact from `a07b11b`.

```sh
export TEST_POSTGRES_URL="$DATABASE_URL"
export TEST_THB_RPC_URL=http://127.0.0.1:8545
export TEST_THB_ARTIFACT=../blockchain-coupon-marketplace-loyalty/artifacts/contracts/THB.sol/THB.json
npm run test:e2e:worker -- --runInBand thb-mint-chain
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/api/test/sql/feat12_acceptance.sql
```
