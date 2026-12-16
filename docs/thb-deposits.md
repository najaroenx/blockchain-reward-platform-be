# Test THB deposits locally

Follow the [demo seed instructions](../README.md#สร้างข้อมูลทดสอบ) to create a fixture merchant account and direct the API to the seeded PostgreSQL database.

Set `MOCK_DEPOSIT_PSP_ENABLED=true` in `.env` for a host run or `.env.api` for Compose, then start or restart the API. For Compose, point `COMPOSE_DATABASE_URL` at the seeded database using its container hostname.

Log in with the active merchant account and run the [deposit collection](../postman/deposits.postman_collection.json) with the API's `baseUrl` and the returned `accessToken`. The collection creates a deposit, replays it, checks the saved status, and exercises validation and authorization errors.

- `POST /v1/deposits` takes a canonical decimal string in `amountSatang` and an `Idempotency-Key` header. The provisional limits default to 2,000 and 5,000,000 satang and can be set with `DEPOSIT_MIN_SATANG` and `DEPOSIT_MAX_SATANG`.
- The checkout budget defaults to 20 new deposits per merchant in a rolling 60-second window. Set `DEPOSIT_CHECKOUT_RATE_LIMIT` and `DEPOSIT_CHECKOUT_RATE_WINDOW_SECONDS` to override it. Both aliases share the budget across API instances. At the limit a new request returns `429 RATE_LIMITED` with `Retry-After` before contacting the PSP. Saved replays return the original deposit response.
- `GET /v1/deposits/{depositId}` reads the record for the authenticated merchant. An expired checkout is reported as `EXPIRED`.
- The mock immediately confirms the requested amount. For `amountSatang: "10050"` the response reports `status: "CONFIRMED"`, `amountSatang: "10050"`, `amountBase: "100500000000000000000"`, and `paymentUrl: null`. The API records simulated payment evidence and confirmation together. `GET` reports the confirmation while `mint` remains `null`. The API disables mock payments by default and rejects this setting in production.

Run the PostgreSQL suite with `TEST_COUPON_POSTGRES_URL` pointing at a migrated test database.

```bash
npm run test:e2e:api -- --runInBand deposits.e2e-spec.ts
```
