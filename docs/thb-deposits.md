# Manual THB deposits in development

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
{"merchantId":"mch_example","amountSatang":"10050"}
```

3. Expect HTTP 201 and a CONFIRMED deposit containing the generated depositId, merchantId, amountSatang, amountBase and confirmedAt. The depositId is the manual reference. The authenticated platform administrator is recorded in confirmed_by. This step creates no webhook, mint or ledger entry.
4. Repeat the same request for HTTP 200 and the saved confirmation. A different merchant or amount under the same administrator and key returns 409. The default limits are 2,000 to 5,000,000 satang and 20 new deposits per merchant per rolling minute. A 429 includes Retry-After.
5. GET `/v1/deposits/{depositId}` with a platform token or a token from the recipient merchant. Other merchants get 404. Both deposit routes also accept the `/api/v1` prefix. Merchant tokens cannot create deposits.
6. POST `/api/v1/auth/logout` with the bearer token. The session can no longer read or replay a deposit.

The old PSP mock flag has been removed. Historical deposits retain their original evidence. The current worker in PR 45 expects PSP evidence. Manual minting requires the changes in BE-0804. Do not use local demo credentials outside development.

## Authorization

Import `AuthModule` in the feature module. The shared [Roles decorator](../apps/api/src/auth/presentation/decorators/roles.decorator.ts) applies bearer verification and role checks in that order. The deposit controller allows `PLATFORM_ADMIN` on POST and both `PLATFORM_ADMIN` and `MERCHANT_ADMIN` on GET.

For writes and replays, the [session authorizer](../apps/api/src/auth/infrastructure/admin-session-authorizer.ts) checks the live account and session in the transaction before reserving or reading an idempotency key. For reads it resolves the merchant scope in the same transaction as the deposit query. The repository filters by the authorized merchant to keep other merchants' deposits private.

Run HTTP tests with `DATABASE_URL` pointing to an isolated, migrated PostgreSQL database. The deposit suite writes and removes fixtures.

```sh
npm run test:e2e:api -- --runInBand deposits.e2e-spec.ts
```
