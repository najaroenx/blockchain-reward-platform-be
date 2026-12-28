# Platform administrator lifecycle and authorization

Platform administrators (`PLATFORM_ADMIN`) perform privileged backoffice actions such as confirming manual THB deposits (`POST /api/v1/deposits`). Accounts live in `platform_admin`, never self-register over HTTP, and authenticate with short-lived ES256 bearer tokens without refresh cookies.

## Provisioning an account in production

Use `npm run platform-admin -- create <username>` from an operator shell or one-off container with `DATABASE_URL` (`postgres://` or `postgresql://`) configured in the environment.

To prevent credentials from leaking into shell history, process arguments (`ps`), or logs:

1. The CLI rejects `--password` flags, extra positional arguments, and interactive TTY `stdin`.
2. Read the password into an unexported shell variable (or pipe directly from a secret manager) and immediately `unset` any temporary variable.
3. Usernames are normalized to lowercase (`1..100` characters matching `/^[a-z0-9._-]+$/`), passwords must be `12..256` characters on a single line, and only an Argon2id hash (`$argon2id$...`) is written to PostgreSQL.

```zsh
read -rs 'admin_password?Platform password: '
printf '\n'
printf '%s\n' "$admin_password" | npm run platform-admin -- create ops.alice
unset admin_password
```

Or directly from a secret store without a shell variable:

```sh
vault kv get -field=password secret/reward/platform-admins/ops.alice \
  | npm run platform-admin -- create ops.alice
```

If the normalized username already exists, `create` exits with status `1` (`Platform administrator username already exists.`) without modifying existing rows. Note: `npm run seed:platform-admin` remains restricted to local `development` databases only.

## Authentication and session model

1. Authenticate via `POST /api/v1/auth/platform/login` with `{ "username": "ops.alice", "password": "..." }`.
2. On success (`200 OK`), the response returns a `Bearer` access token (`subject.kind === "PLATFORM_ADMIN"`) and sets no `refresh_token` cookie.
3. Presenting any `PLATFORM_ADMIN` session token to `POST /api/v1/auth/refresh` returns `401 REFRESH_TOKEN_INVALID`.
4. Five failed password attempts within 15 minutes lock the identifier and return `423 ACCOUNT_LOCKED` with a `Retry-After` header.

## RBAC enforcement pattern

Every platform-restricted endpoint enforces two layers:

1. **HTTP guard layer:** Decorate controller routes with `@Roles(ActorKind.PLATFORM_ADMIN)` (from `apps/api/src/auth/presentation/decorators/roles.decorator.ts`), which chains `BearerAuthGuard` (ES256 signature, `kid`, `exp`, `iss`/`aud`) and `RolesGuard` (`403 FORBIDDEN` for `MERCHANT_ADMIN` or `CUSTOMER` tokens).
2. **Transactional liveness check:** Inside the write transaction, call `AdminSessionAuthorizer.requirePlatformAdmin(manager, identity)` (or `requireLiveSession` for shared endpoints). This locks `platform_admin` and `auth_session` `FOR SHARE`, rejecting disabled administrators or revoked/expired sessions with `401 UNAUTHENTICATED` before any business mutation commits.

## Audit attribution

Platform administrator actions are attributed across three durable audit surfaces:

* **`auth_event`:** Records `LOGIN_OK`, `LOGOUT`, and `ADMIN_REVOKED` with `subject_kind = 'PLATFORM_ADMIN'`, `subject_id = 'plat_...'`, `session_id`, and `ip_hash`.
* **`thb_deposit` and `deposit_verification`:** Manual deposit confirmations record `thb_deposit.confirmed_by = platform_admin.id` (enforced by `ck_dep_needs_webhook` and `trg_manual_deposit_insert`, immutable after insert) and expose `verification.operatorId` to platform administrators.
* **`operation` and `operation_event`:** Downstream mint operations (`kind = 'THB_MINT'`) link `operation.subject_id = thb_deposit.id` and append status transitions to `operation_event` via `trg_operation_event_write`.

## Disabling an account (immediate rollback / revocation)

To revoke access for an operator immediately without deleting audit history:

```sh
npm run platform-admin -- disable ops.alice
```

`disable` sets `platform_admin.disabled_at = COALESCE(disabled_at, now())`:

1. Database trigger `auth_platform_admin_disabled` (migration `0039`) atomically updates all unrevoked `auth_session` rows for that administrator to `revoked_at = GREATEST(created_at, disabled_at)` and `revoked_reason = 'ADMIN_REVOKED'`.
2. Any previously issued bearer token for that administrator immediately receives `401` on `GET /api/v1/auth/sessions`, `DELETE /api/v1/auth/sessions`, and `POST /api/v1/deposits`, and subsequent `POST /api/v1/auth/platform/login` attempts fail with `401 INVALID_CREDENTIALS`.
3. Historical `thb_deposit.confirmed_by` and `auth_event` references remain intact.
