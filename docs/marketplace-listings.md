# Marketplace listings runtime and contract verification

## Verified smart contract behavior

Source repository: `corp-ais/blockchain-coupon-marketplace-loyalty`

- `@app/contracts` ABI manifest revision: `1dc42d555046830c7320e46052696f62ab380dad` (`origin/feature/version2.0`).
- Local sandbox artifact revision: `a07b11b892ad2310374aab4303871bdc60b1b5aa` (`origin/main`).
- Both revisions expose identical listing and delisting entry points and events:
  - `Coupon.setApprovalForAll(address operator, bool approved)` emits `ApprovalForAll(address indexed account, address indexed operator, bool approved)`.
  - `Marketplace.listCoupon(uint256 typeId, uint256 amount, uint256 pricePerUnit, address paymentToken)` transfers `amount` ERC-1155 units from `msg.sender` to `Marketplace` and emits `CouponListed(uint256 indexed listingId, uint256 indexed typeId, address indexed seller, uint256 amount, uint256 pricePerUnit, address paymentToken)`.
  - `Marketplace.delistCoupon(uint256 listingId)` deactivates the listing, returns remaining unsold ERC-1155 units to `seller` in the same transaction, and emits `CouponDelisted(uint256 indexed listingId, address indexed seller)`.
- Discrepancies with legacy reference packs `FEAT-08` and `FEAT-09`:
  1. On-chain listing creation uses two steps (`setApprovalForAll`, then `listCoupon`), not `approveCoupon -> createListing -> lockInVault`. `Vault.sol` holds THB buyer funds only and never holds ERC-1155 coupons.
  2. On-chain delisting uses one atomic step (`delistCoupon`), not `cancelListing -> releaseFromVault`.
  3. Both `listCoupon` and `delistCoupon` require `msg.sender == seller` (`NotSeller` / `NotCouponOwner`). `Marketplace.owner()` cannot call `delistCoupon` for another seller. When `PLATFORM_ADMIN` orders `DELETE /api/v1/listings/{listingId}`, PostgreSQL records `actor_scope = 'admin:<adminId>'` and `operation_event` (`actor = 'PLATFORM_ADMIN'`, `metadata.by = '<adminId>'`), while the Worker signs `delistCoupon` with the listing seller's custodial wallet.
  4. `paymentToken` is always a non-zero ERC-20 contract address: `Marketplace.thbToken()` for `THB` listings and `point_type_chain.contract_address` for `POINT` listings.
  5. In `a07b11b` (`origin/main`), `_executeDelistCoupon` calls `vault.hasActiveEscrow(listingId)` with a listing ID instead of an escrow ID; `1dc42d5` (`origin/feature/version2.0`) fixes this by keeping buyer escrows per purchase. Under the backend full-listing purchase invariant (`0013` `uq_purchase_listing`), an unpurchased `ACTIVE` listing has no buyer escrow in `Vault`.

## API endpoints

- `POST /api/v1/listings` (`BE-0702`): Authenticated `MERCHANT_ADMIN` or `CUSTOMER` with `Idempotency-Key`. Allocates `quantity` (`1..500`) held coupon codes in FIFO order, creates `COUPON_UNIT` + `LISTING` reservations, and queues `listing.create.v1` (`202 Accepted`, `stepCount: 2`).
- `DELETE /api/v1/listings/{listingId}` (`BE-0706`): Authenticated `MERCHANT_ADMIN`, `CUSTOMER`, or `PLATFORM_ADMIN` with `Idempotency-Key`.
  - Returns `202 Accepted` (`status: 'ACTIVE'`, `stepCount: 1`) and queues `listing.delete.v1`.
  - Returns identical `404 listing_not_found` when the listing does not exist or belongs to another seller (`F5`).
  - Returns `409 LISTING_NOT_ACTIVE` when `listing.status` is `PENDING`, `SOLD`, `DELISTED`, or `FAILED`.
  - Returns `409 LISTING_BUSY` when another `LISTING_CREATE`, `LISTING_DELETE`, or `LISTING_BUY` operation is in flight (`uq_listing_inflight`).

## Worker configuration

Set the following environment variables on `apps/worker` to enable `LISTING_CREATE` (`listing.create.v1`) and `LISTING_DELETE` (`listing.delete.v1`) processing:

- `MARKETPLACE_LISTING_ENABLED=true`
- `RPC_URL` and `CHAIN_ID`
- `MARKETPLACE_CONTRACT_ADDRESS` (and optional `MARKETPLACE_CONTRACT_RUNTIME_HASH`, `MARKETPLACE_CONTRACT_ABI`)
- `COUPON_CONTRACT_ADDRESS`
- `THB_CONTRACT_ADDRESS`
- `KMS_REGION` in production (uses custodial `wallet.kms_key_ref` / `wallet.key_ref`), or `MARKETPLACE_SELLER_LOCAL_KEYS` JSON map on local chains (`235`, `1337`, `31337`).

## Indexer configuration

Set both contract addresses on `apps/indexer` so `ReaderService` verifies receipts and finalizes listing steps:

- When `INDEXER_CONTRACT_ABI=Marketplace`: set `INDEXER_CONTRACT_ADDRESS` to Marketplace and `INDEXER_MARKETPLACE_COUPON_ADDRESS` (or `COUPON_CONTRACT_ADDRESS`) to Coupon.
- When `INDEXER_CONTRACT_ABI=Coupon`: set `INDEXER_CONTRACT_ADDRESS` to Coupon and `MARKETPLACE_CONTRACT_ADDRESS` to Marketplace.
- Optional `THB_CONTRACT_ADDRESS`: verified against `Marketplace.thbToken()` at each canonical block.

## State transitions and reservations

1. `POST /api/v1/listings` creates `listing` (`PENDING`), `listing_item` rows, `operation` (`LISTING_CREATE`, `PENDING`), `COUPON_UNIT` + `LISTING` reservations, two `operation_step` rows (`setApprovalForAll`, `listCoupon`), and `outbox` (`listing.create.v1`).
2. Worker signs step 1 (`setApprovalForAll`) with the seller wallet, records `raw_tx` and `nonce` before broadcast, and submits it (`operation = SUBMITTED`).
3. Indexer confirms step 1 from canonical receipt logs and marks step 1 `FINALIZED` at `f_finality_depth(now())`.
4. Worker signs and broadcasts step 2 (`listCoupon`) only after step 1 is `FINALIZED` (`trg_step_order_gate`).
5. At finality of `CouponListed`, Indexer writes `listing_chain`, transitions `listing` to `ACTIVE`, transitions `operation` to `FINALIZED`, and keeps `COUPON_UNIT` and `LISTING` reservations open until the listing is delisted or sold.
6. If step 1 or step 2 reverts (`receipt.status = 0`), Indexer waits for finality depth, marks `operation` `CHAIN_REVERTED`, marks `listing` `FAILED`, and releases all reservations for that operation so the coupon codes can be listed again.
7. `DELETE /api/v1/listings/{listingId}` creates `operation` (`LISTING_DELETE`, `PENDING`), one `operation_step` (`delistCoupon`), and `outbox` (`listing.delete.v1`).
8. At finality of `CouponDelisted`, Indexer sets `listing_chain` (`close_reason = 'CANCELLED'`, `closed_block`, `closed_tx_hash`), transitions `listing` to `DELISTED`, releases all open `COUPON_UNIT` and `LISTING` reservations from the listing's `LISTING_CREATE` operation, and marks `LISTING_DELETE` `FINALIZED`.
9. If `delistCoupon` reverts on-chain (`receipt.status = 0`, for example when a buyer purchase executes first), Indexer waits for finality depth and marks `LISTING_DELETE` `CHAIN_REVERTED` without modifying `listing`, `listing_chain`, buyer `Vault` escrow, or reservations (`FEAT-09 T27`).

## Verification commands

1. Apply migrations through `1732600000038-ListingOperationProjector`.
2. Run API E2E suites against PostgreSQL:
   ```bash
   npm run test:e2e:api -- --runInBand create-listing.e2e-spec.ts delist-listing.e2e-spec.ts
   ```
3. Run Hardhat + PostgreSQL full-journey suites (`Create -> List -> Delist -> Re-list`, admin delist, shallow reorg, and buyer race revert):
   ```bash
   TEST_MARKETPLACE_RPC_URL=http://127.0.0.1:18545 TEST_POSTGRES_URL="$DATABASE_URL" \
     npx jest --config ./apps/worker/test/jest-e2e.json --runInBand \
     apps/worker/test/listing-create-chain.e2e-spec.ts \
     apps/worker/test/listing-delist-journey.e2e-spec.ts
   ```
