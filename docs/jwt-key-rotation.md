# Zero-downtime JWT signing key rotation

The API signs `ES256` access tokens using an asymmetric EC P-256 key stored in HashiCorp Vault Transit (`ecdsa-p256`) or AWS KMS (`ECC_NIST_P256`). Local PEM keys (`AUTH_SIGNING_PRIVATE_KEY_PEM` and `AUTH_VERIFYING_PUBLIC_KEYS_PEM`) are restricted to `development` and `test`.

Every issued access token includes an RFC 7638 JWK thumbprint in `header.kid`. At startup, the API loads the active signing public key and any configured verification public keys into an in-memory `Map<string, KeyObject>` keyed by `kid`, and publishes the public key set at `GET /.well-known/jwks.json` (`Cache-Control: public, max-age=60`). Request-time verification requires a non-empty `header.kid`, selects only from the preloaded `Map`, and makes zero network calls to Vault or KMS.

## Why sessions survive key rotation

Refresh tokens are not JWTs and are not signed by the JWT signing key. Each `MERCHANT_ADMIN` or `CUSTOMER` session stores only the SHA-256 digest of an opaque 256-bit random token in `auth_session.refresh_token_hash`.

When signing moves from Key A (`v1`) to Key B (`v2`):

1. Existing access tokens signed by Key A remain valid throughout Stage 3 while Key A stays in the verification set.
2. When a client's access token expires (or after Key A is retired), `POST /api/v1/auth/refresh` validates the `refresh_token` cookie against PostgreSQL and issues a new access token signed by Key B (`kid` of Key B) without prompting the user to log in again.
3. `PLATFORM_ADMIN` accounts do not hold refresh cookies (`POST /api/v1/auth/platform/login`); operators re-authenticate once their bearer token expires.

## Timing rules and safety invariants

* **Never combine Stage 2 and Stage 3 in one deployment.** Every API instance must load the new verification key (Stage 2) before any instance begins signing with it (Stage 3). Combining them causes un-updated instances during a rolling deploy to return `401` for tokens minted by updated instances.
* **JWKS cache window between Stage 2 and Stage 3:** Wait at least `60` seconds after Stage 2 finishes deploying across all instances so downstream consumers respecting `Cache-Control: public, max-age=60` on `GET /.well-known/jwks.json` refresh their cached key set.
* **Token lifetime wait window between Stage 3 and Stage 4:** Wait strictly longer than `AUTH_ACCESS_TOKEN_TTL_SECONDS` (default `86400` seconds = 24 hours, plus a small clock-skew buffer such as 5 minutes) after the last API instance completes Stage 3 before retiring the old key in Stage 4.
* **Startup fail-fast:** If any configured signing or verification key fails to load or is not EC P-256, the API refuses to start and logs the offending key identifier or version without exposing tokens or key material. Always remove a retired key from API configuration (Stage 4) before disabling, deleting, or trimming it in KMS or Vault.
* **Active key inclusion:** The active signing key (`AUTH_VAULT_SIGNING_VERSION` or `AUTH_SIGNING_KEY_ID`) is always included first in the verification set and in `GET /.well-known/jwks.json`; you do not need to repeat it in `AUTH_VAULT_VERIFYING_VERSIONS` or `AUTH_VERIFYING_KEY_IDS`.

## Least-privilege runtime policies

### HashiCorp Vault Transit ACL policy

Grant the API runtime token `read` on the key metadata endpoint (to load public keys at boot) and `update` on the `sha2-256` sign sub-path. Do not grant `rotate`, `config`, `trim`, `delete`, or `export`:

```hcl
path "transit/keys/auth-jwt" {
  capabilities = ["read"]
}

path "transit/sign/auth-jwt/sha2-256" {
  capabilities = ["update"]
}
```

Key creation (`type = "ecdsa-p256"`, `exportable = false` by default) and rotation (`POST /v1/transit/keys/auth-jwt/rotate`) are performed out-of-band with an operator token.

### AWS KMS IAM policy

Keep `KMS_KEY_ARN` and `KMS_REGION` unset on the API role (those belong exclusively to the worker's blockchain transaction signer). Grant `kms:GetPublicKey` on all verifying keys and `kms:Sign` only on the active signing key:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadAuthVerificationPublicKeys",
      "Effect": "Allow",
      "Action": ["kms:GetPublicKey"],
      "Resource": [
        "arn:aws:kms:ap-southeast-1:123456789012:key/<key-a-id>",
        "arn:aws:kms:ap-southeast-1:123456789012:key/<key-b-id>"
      ]
    },
    {
      "Sid": "SignWithActiveAuthKeyOnly",
      "Effect": "Allow",
      "Action": ["kms:Sign"],
      "Resource": ["arn:aws:kms:ap-southeast-1:123456789012:key/<active-signing-key-id>"],
      "Condition": {
        "StringEquals": {
          "kms:SigningAlgorithm": "ECDSA_SHA_256"
        }
      }
    }
  ]
}
```

## Planned 4-stage rotation: HashiCorp Vault Transit

Relevant environment variables:

* `AUTH_VAULT_ADDR`, `AUTH_VAULT_TOKEN`, `AUTH_VAULT_TRANSIT_KEY`
* `AUTH_VAULT_SIGNING_VERSION` (optional positive integer; defaults to Vault's `latest_version`)
* `AUTH_VAULT_VERIFYING_VERSIONS` (optional comma-separated positive integers, e.g. `1,2`; when omitted, loads all versions in Vault `>= max(1, min_available_version, min_decryption_version)`)

Assume the current active version is `1` and you are rotating to version `2`.

### Stage 1: Baseline (`sign = v1`, `verify = v1`)

1. Confirm `GET /v1/transit/keys/auth-jwt` shows `latest_version = 1`.
2. Pin `AUTH_VAULT_SIGNING_VERSION=1` in the API environment before rotating the key in Vault so an unplanned pod restart after `rotate` does not jump straight to signing with `v2` before all instances verify `v2`.

### Stage 2: Pre-publish `v2` (`sign = v1`, `verify = v1, v2`)

1. Rotate the transit key in Vault using an operator token:

   ```sh
   curl --fail -sS -X POST \
     -H "X-Vault-Token: ${VAULT_OPERATOR_TOKEN}" \
     "${AUTH_VAULT_ADDR}/v1/transit/keys/auth-jwt/rotate"
   ```

2. Deploy all API instances with:

   ```dotenv
   AUTH_VAULT_SIGNING_VERSION=1
   AUTH_VAULT_VERIFYING_VERSIONS=1,2
   ```

   (You may also omit `AUTH_VAULT_VERIFYING_VERSIONS` so all available versions `1` and `2` load automatically.)
3. Verify `GET /.well-known/jwks.json` returns 2 keys and wait at least `60` seconds after all instances are healthy.

### Stage 3: Switch signing to `v2` (`sign = v2`, `verify = v1, v2`)

1. Update API configuration and roll out across all instances:

   ```dotenv
   AUTH_VAULT_SIGNING_VERSION=2
   AUTH_VAULT_VERIFYING_VERSIONS=1,2
   ```

2. Confirm newly issued login and refresh tokens carry `v2`'s `kid` while pre-existing `v1` tokens continue to pass authenticated endpoints.
3. Wait strictly longer than `AUTH_ACCESS_TOKEN_TTL_SECONDS` (default `86400` seconds = 24 hours) after the last instance completes rollout.

### Stage 4: Retire `v1` (`sign = v2`, `verify = v2`)

1. Update API configuration and roll out across all instances:

   ```dotenv
   AUTH_VAULT_SIGNING_VERSION=2
   AUTH_VAULT_VERIFYING_VERSIONS=2
   ```

2. Confirm `GET /.well-known/jwks.json` returns only `v2`'s key and any remaining `v1` token receives `401`.
3. Optionally advance Vault's minimum version floor so future restarts without `AUTH_VAULT_VERIFYING_VERSIONS` also exclude `v1`:

   ```sh
   curl --fail -sS -X POST \
     -H "X-Vault-Token: ${VAULT_OPERATOR_TOKEN}" \
     -H "Content-Type: application/json" \
     -d '{"min_decryption_version": 2, "min_encryption_version": 2}' \
     "${AUTH_VAULT_ADDR}/v1/transit/keys/auth-jwt/config"
   ```

## Planned 4-stage rotation: AWS KMS

AWS KMS does not support automatic rotation for asymmetric `ECC_NIST_P256` keys; create a new KMS key for each rotation.

Relevant environment variables:

* `AUTH_SIGNING_KEY_ID` (active KMS key ARN or ID)
* `AUTH_SIGNING_KMS_REGION`
* `AUTH_VERIFYING_KEY_IDS` (optional comma-separated additional KMS key ARNs or IDs)

### Stage 1: Baseline (`sign = Key A`, `verify = Key A`)

* `AUTH_SIGNING_KEY_ID=<key-a-arn>`
* `AUTH_VERIFYING_KEY_IDS` unset

### Stage 2: Pre-publish Key B (`sign = Key A`, `verify = Key A, Key B`)

1. Create Key B (`ECC_NIST_P256`, `SIGN_VERIFY`):

   ```sh
   aws kms create-key \
     --region ap-southeast-1 \
     --key-spec ECC_NIST_P256 \
     --key-usage SIGN_VERIFY \
     --description "reward-platform auth JWT signing key"
   ```

2. Grant the API IAM role `kms:GetPublicKey` on Key B (keep `kms:Sign` on Key A only).
3. Deploy all API instances with:

   ```dotenv
   AUTH_SIGNING_KEY_ID=<key-a-arn>
   AUTH_VERIFYING_KEY_IDS=<key-b-arn>
   ```

4. Confirm `GET /.well-known/jwks.json` lists both `kid` entries and wait at least `60` seconds.

### Stage 3: Switch signing to Key B (`sign = Key B`, `verify = Key B, Key A`)

1. Grant the API IAM role `kms:Sign` on Key B (`kms:GetPublicKey` remains on both Key A and Key B).
2. Deploy all API instances with:

   ```dotenv
   AUTH_SIGNING_KEY_ID=<key-b-arn>
   AUTH_VERIFYING_KEY_IDS=<key-a-arn>
   ```

3. Remove `kms:Sign` from Key A once all instances have rolled over (keep `kms:GetPublicKey` on Key A until Stage 4 completes).
4. Wait strictly longer than `AUTH_ACCESS_TOKEN_TTL_SECONDS` (default `86400` seconds = 24 hours) after the last instance completes rollout.

### Stage 4: Retire Key A (`sign = Key B`, `verify = Key B`)

1. Unset `AUTH_VERIFYING_KEY_IDS` (leaving `AUTH_SIGNING_KEY_ID=<key-b-arn>`) and deploy across all API instances.
2. Confirm `GET /.well-known/jwks.json` serves only Key B's JWK.
3. Remove `kms:GetPublicKey` for Key A from the API IAM policy, then disable Key A in KMS (`aws kms disable-key --key-id <key-a-arn>`).

## Emergency compromise cutover

Use this procedure when private-key compromise or unauthorized signing access on Key A (`v1`) is suspected and all Key A access tokens must be invalidated immediately:

1. **Vault Transit:** Rotate the key to `v2` (`POST /v1/transit/keys/auth-jwt/rotate`) if `v2` does not yet exist, then immediately deploy all API instances with `AUTH_VAULT_SIGNING_VERSION=2` and `AUTH_VAULT_VERIFYING_VERSIONS=2` (skipping Stages 2 and 3). Raise `min_decryption_version` and `min_encryption_version` to `2` in Vault, and revoke any compromised Vault token.
2. **AWS KMS:** Create Key B, grant the API role `kms:GetPublicKey` and `kms:Sign` on Key B, immediately deploy all API instances with `AUTH_SIGNING_KEY_ID=<key-b-arn>` and `AUTH_VERIFYING_KEY_IDS` unset, and disable Key A (`aws kms disable-key --key-id <key-a-arn>`).

Impact during emergency cutover:

* Every access token signed by Key A fails immediately with `401`.
* During the rolling deployment window, brief `401` responses can occur until all instances converge on Key B.
* Legitimate `MERCHANT_ADMIN` and `CUSTOMER` sessions recover automatically without re-entering credentials by calling `POST /api/v1/auth/refresh`. `PLATFORM_ADMIN` operators log in again via `POST /api/v1/auth/platform/login`.

## Stage-by-stage rollback

* **Rollback from Stage 2 (`sign = A`, `verify = A, B` -> Stage 1):** Remove Key B from `AUTH_VERIFYING_KEY_IDS` (or set `AUTH_VAULT_VERIFYING_VERSIONS=1` with `AUTH_VAULT_SIGNING_VERSION=1`) and redeploy. Zero tokens were signed by Key B, so rollback causes zero `401` errors.
* **Rollback from Stage 3 (`sign = B`, `verify = A, B` -> Stage 2):** Keep both keys in the verification set (`AUTH_VERIFYING_KEY_IDS=<key-b-arn>` with `AUTH_SIGNING_KEY_ID=<key-a-arn>`, or `AUTH_VAULT_SIGNING_VERSION=1` with `AUTH_VAULT_VERIFYING_VERSIONS=1,2`), ensure `kms:Sign` is enabled on Key A, and redeploy. Keep Key B in the verification set for `> AUTH_ACCESS_TOKEN_TTL_SECONDS` (default 24 hours) so tokens already minted during Stage 3 remain valid until they expire naturally.
* **Rollback from Stage 4 (`sign = B`, `verify = B`):** Only possible if Key A (`v1`) has not been deleted or trimmed. Re-enable Key A in KMS (`aws kms enable-key`) or lower `min_decryption_version` in Vault first, deploy Stage 3 (`sign = B`, `verify = A, B`) across all instances, and only then switch signing back to Key A (`Stage 2`) if required.
