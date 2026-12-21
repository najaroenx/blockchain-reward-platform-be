# Marketplace listings runtime and contract verification

## Verified smart contract behavior

Source repository: `corp-ais/blockchain-coupon-marketplace-loyalty`

- `@app/contracts` ABI manifest revision: `1dc42d555046830c7320e46052696f62ab380dad` (`origin/feature/version2.0`).
- Local sandbox artifact revision: `a07b11b892ad2310374aab4303871bdc60b1b5aa` (`origin/main`).
- Both revisions expose identical listing entry points and events:
  - `Coupon.setApprovalForAll(address operator, bool approved)` emits `ApprovalForAll(address indexed account, address indexed operator, bool approved)`.
  - `Marketplace.listCoupon(uint256 typeId, uint256 amount, uint256 pricePerUnit, address paymentToken)` transfers `amount` ERC-1155 units from `msg.sender` to `Marketplace` and emits `CouponListed(uint256 indexed listingId, uint256 indexed typeId, address indexed seller, uint256 amount, uint256 pricePerUnit, address paymentToken)`.
- Discrepancies with legacy reference pack `FEAT-08`:
  1. On-chain listing creation uses two steps (`setApprovalForAll`, then `listCoupon`), not `approveCoupon -> createListing -> lockInVault`. `Vault.sol` holds THB buyer funds only and never holds ERC-1155 coupons.
  2. `Marketplace.listCoupon` requires `msg.sender` to be the whitelisted seller wallet, not the platform `owner()` signer.
  3. `paymentToken` is always a non-zero ERC-20 contract address: `Marketplace.thbToken()` for `THB` listings and `point_type_chain.contract_address` for `POINT` listings.

## Worker configuration

Set the following environment variables on `apps/worker` to enable `LISTING_CREATE` (`listing.create.v1`) processing:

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
