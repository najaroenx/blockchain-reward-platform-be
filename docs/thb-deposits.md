# Test THB deposits locally

Follow the [demo seed instructions](../README.md#สร้างข้อมูลทดสอบ) to create a fixture merchant account and direct the API to the seeded PostgreSQL database.

Set `MOCK_DEPOSIT_PSP_ENABLED=true` in `.env` for a host run or `.env.api` for Compose, then start or restart the API. For Compose, point `COMPOSE_DATABASE_URL` at the seeded database using its container hostname.

Log in with the active merchant account and run the [deposit collection](../postman/deposits.postman_collection.json) with the API's `baseUrl` and the returned `accessToken`. The collection creates a deposit, replays it, checks the saved status, and exercises validation and authorization errors.

- `POST /v1/deposits` takes a canonical decimal string in `amountSatang` and an `Idempotency-Key` header. The provisional limits default to 2,000 and 5,000,000 satang and can be set with `DEPOSIT_MIN_SATANG` and `DEPOSIT_MAX_SATANG`.
- `GET /v1/deposits/{depositId}` reads the record for the authenticated merchant. An expired checkout is reported as `EXPIRED`.
- The mock returns a placeholder checkout URL under `payments.invalid`. Confirmation and minting are handled in later issues. The API disables mock checkout by default and rejects this setting in production.

Run the PostgreSQL suite with `TEST_COUPON_POSTGRES_URL` pointing at a migrated test database.

```bash
npm run test:e2e:api -- --runInBand deposits.e2e-spec.ts
```
