#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="${SANDBOX_DATA_DIR:-/data}"
PG_DATA="${DATA_DIR}/postgres"
BESU_DATA="${DATA_DIR}/besu"
PG_BIN="$(ls -d /usr/lib/postgresql/*/bin | head -n 1)"

PG_USER="${POSTGRES_USER:-reward}"
PG_PASSWORD="${POSTGRES_PASSWORD:-local-development-only}"
PG_DB="${POSTGRES_DB:-reward}"
export DATABASE_URL="postgresql://${PG_USER}:${PG_PASSWORD}@127.0.0.1:5432/${PG_DB}"

mkdir -p "${PG_DATA}" "${BESU_DATA}" /run/postgresql
touch "${DATA_DIR}/postgres.log"
chown -R postgres:postgres "${PG_DATA}" /run/postgresql "${DATA_DIR}/postgres.log"
chmod 700 "${PG_DATA}"

API_PID=""
WORKER_PID=""
INDEXER_PID=""
BESU_PID=""
VAULT_PID=""
KMS_PID=""

shutdown() {
  echo "[sandbox] Shutting down services..."
  for pid in "${API_PID}" "${WORKER_PID}" "${INDEXER_PID}" "${KMS_PID}" "${VAULT_PID}"; do
    if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
      kill -TERM "${pid}" 2>/dev/null || true
    fi
  done
  if [[ -n "${BESU_PID}" ]] && kill -0 "${BESU_PID}" 2>/dev/null; then
    kill -TERM "${BESU_PID}" 2>/dev/null || true
    wait "${BESU_PID}" 2>/dev/null || true
  fi
  gosu postgres "${PG_BIN}/pg_ctl" -D "${PG_DATA}" -m fast stop >/dev/null 2>&1 || true
  exit 0
}
trap shutdown SIGTERM SIGINT

if [[ ! -f "${PG_DATA}/PG_VERSION" ]]; then
  echo "[sandbox] Initializing PostgreSQL cluster..."
  gosu postgres "${PG_BIN}/initdb" -D "${PG_DATA}" --username=postgres --auth=trust --encoding=UTF8 >/dev/null
  {
    echo "listen_addresses = '0.0.0.0'"
    echo "port = 5432"
  } >> "${PG_DATA}/postgresql.conf"
  echo "host all all 0.0.0.0/0 scram-sha-256" >> "${PG_DATA}/pg_hba.conf"

  gosu postgres "${PG_BIN}/pg_ctl" -D "${PG_DATA}" -l "${DATA_DIR}/postgres.log" -w start >/dev/null
  gosu postgres psql -v ON_ERROR_STOP=1 --username postgres >/dev/null <<EOSQL
CREATE USER ${PG_USER} WITH PASSWORD '${PG_PASSWORD}' CREATEDB;
CREATE DATABASE ${PG_DB} OWNER ${PG_USER};
EOSQL
else
  echo "[sandbox] Starting PostgreSQL..."
  gosu postgres "${PG_BIN}/pg_ctl" -D "${PG_DATA}" -l "${DATA_DIR}/postgres.log" -w start >/dev/null
fi

SANDBOX_VALIDATOR_KEY_FILE="${BESU_DATA}/validator.key" \
SANDBOX_AUTH_PEM_FILE="${DATA_DIR}/auth-signing-key.pem" \
  node /app/sandbox/prepare-keys.mjs

VAULT_ROOT_TOKEN="${VAULT_DEV_ROOT_TOKEN_ID:-sandbox-root-token}"
echo "[sandbox] Starting HashiCorp Vault dev server (:8200)..."
VAULT_ADDR="http://127.0.0.1:8200" \
  vault server -dev \
  -dev-root-token-id="${VAULT_ROOT_TOKEN}" \
  -dev-listen-address="0.0.0.0:8200" \
  > "${DATA_DIR}/vault.log" 2>&1 &
VAULT_PID=$!

for _ in $(seq 1 30); do
  if VAULT_ADDR="http://127.0.0.1:8200" vault status >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done
VAULT_ADDR="http://127.0.0.1:8200" VAULT_TOKEN="${VAULT_ROOT_TOKEN}" \
  vault secrets enable transit >/dev/null 2>&1 || true

echo "[sandbox] Starting local AWS KMS emulator (:4566)..."
SANDBOX_DATA_DIR="${DATA_DIR}" \
KMS_PORT="4566" \
AWS_REGION="${MERCHANT_WALLET_KMS_REGION:-ap-southeast-1}" \
  node /app/sandbox/kms-local.mjs \
  > "${DATA_DIR}/kms.log" 2>&1 &
KMS_PID=$!

echo "[sandbox] Starting Hyperledger Besu QBFT single-node (chainId=235)..."
/opt/besu/bin/besu \
  --genesis-file=/app/sandbox/besu/genesis.json \
  --config-file=/app/sandbox/besu/config.toml \
  --data-path="${BESU_DATA}" \
  --node-private-key-file="${BESU_DATA}/validator.key" \
  > "${DATA_DIR}/besu.log" 2>&1 &
BESU_PID=$!

RPC_URL="http://127.0.0.1:8545" \
CHAIN_ID="235" \
SANDBOX_DATA_DIR="${DATA_DIR}" \
  node /app/sandbox/bootstrap.mjs

set -a
# shellcheck disable=SC1090
source "${DATA_DIR}/sandbox.env"
set +a

if [[ -z "${AUTH_SIGNING_PRIVATE_KEY_PEM:-}" ]]; then
  AUTH_SIGNING_PRIVATE_KEY_PEM="$(cat "${DATA_DIR}/auth-signing-key.pem")"
fi

echo "[sandbox] Starting API (:3000), Worker, and Indexer (:3001)..."

env -i \
  PATH="${PATH}" \
  HOME="/root" \
  NODE_ENV="production" \
  APP_ENV="${APP_ENV:-development}" \
  LOG_LEVEL="${LOG_LEVEL:-info}" \
  HOST="0.0.0.0" \
  PORT="${API_PORT:-3000}" \
  DATABASE_URL="${DATABASE_URL}" \
  POINT_TYPE_ADMISSION_ENABLED="${POINT_TYPE_ADMISSION_ENABLED:-true}" \
  AUTH_ACCESS_TOKEN_TTL_SECONDS="${AUTH_ACCESS_TOKEN_TTL_SECONDS:-86400}" \
  AUTH_SIGNING_PRIVATE_KEY_PEM="${AUTH_SIGNING_PRIVATE_KEY_PEM}" \
  MERCHANT_WALLET_KMS_REGION="${MERCHANT_WALLET_KMS_REGION:-ap-southeast-1}" \
  AWS_ENDPOINT_URL_KMS="http://127.0.0.1:4566" \
  AWS_ACCESS_KEY_ID="local-only" \
  AWS_SECRET_ACCESS_KEY="local-only" \
  AWS_EC2_METADATA_DISABLED="true" \
  VAULT_ADDR="http://127.0.0.1:8200" \
  VAULT_TOKEN="${VAULT_ROOT_TOKEN}" \
  node /app/dist/apps/api/main.js &
API_PID=$!

env -i \
  PATH="${PATH}" \
  HOME="/root" \
  NODE_ENV="production" \
  APP_ENV="${APP_ENV:-development}" \
  DATABASE_URL="${DATABASE_URL}" \
  WORKER_LEASE_SECONDS="${WORKER_LEASE_SECONDS:-15}" \
  RPC_URL="http://127.0.0.1:8545" \
  CHAIN_ID="${CHAIN_ID}" \
  COUPON_CONTRACT_ADDRESS="${COUPON_CONTRACT_ADDRESS}" \
  COUPON_CONTRACT_RUNTIME_HASH="${COUPON_CONTRACT_RUNTIME_HASH}" \
  COUPON_WORKER_LOCAL_PRIVATE_KEY="${COUPON_WORKER_LOCAL_PRIVATE_KEY}" \
  MERCHANT_PROVISION_ENABLED="${MERCHANT_PROVISION_ENABLED:-true}" \
  MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY="${MERCHANT_PROVISION_OWNER_LOCAL_PRIVATE_KEY}" \
  MARKETPLACE_CONTRACT_ADDRESS="${MARKETPLACE_CONTRACT_ADDRESS}" \
  KMS_REGION="${MERCHANT_WALLET_KMS_REGION:-ap-southeast-1}" \
  AWS_ENDPOINT_URL_KMS="http://127.0.0.1:4566" \
  AWS_ACCESS_KEY_ID="local-only" \
  AWS_SECRET_ACCESS_KEY="local-only" \
  AWS_EC2_METADATA_DISABLED="true" \
  node /app/dist/apps/worker/main.js &
WORKER_PID=$!

env -i \
  PATH="${PATH}" \
  HOME="/root" \
  NODE_ENV="production" \
  APP_ENV="${APP_ENV:-development}" \
  PORT="${INDEXER_PORT:-3001}" \
  DATABASE_URL="${DATABASE_URL}" \
  RPC_URL="http://127.0.0.1:8545" \
  CHAIN_ID="${CHAIN_ID}" \
  INDEXER_CONTRACT_ADDRESS="${INDEXER_CONTRACT_ADDRESS}" \
  INDEXER_CONTRACT_ABI="${INDEXER_CONTRACT_ABI}" \
  MARKETPLACE_CONTRACT_ADDRESS="${MARKETPLACE_CONTRACT_ADDRESS}" \
  COUPON_CONTRACT_ADDRESS="${COUPON_CONTRACT_ADDRESS}" \
  INDEXER_START_BLOCK="${INDEXER_START_BLOCK}" \
  INDEXER_START_BLOCK_HASH="${INDEXER_START_BLOCK_HASH}" \
  INDEXER_POLL_MS="${INDEXER_POLL_MS:-1000}" \
  node /app/dist/apps/indexer/main.js &
INDEXER_PID=$!

echo "=================================================================="
echo " Reward Platform + Besu QBFT + Vault/KMS Sandbox Ready"
echo " - API & Swagger      : http://127.0.0.1:${API_PORT:-3000}/docs"
echo " - Indexer            : http://127.0.0.1:${INDEXER_PORT:-3001}/"
echo " - Besu JSON-RPC      : http://127.0.0.1:8545 (chainId=${CHAIN_ID})"
echo " - HashiCorp Vault UI : http://127.0.0.1:8200/ui/ (token: ${VAULT_ROOT_TOKEN})"
echo " - Local AWS KMS      : http://127.0.0.1:4566 (region=${MERCHANT_WALLET_KMS_REGION:-ap-southeast-1})"
echo " - Coupon             : ${COUPON_CONTRACT_ADDRESS}"
echo " - Marketplace        : ${MARKETPLACE_CONTRACT_ADDRESS}"
echo " - THB                : ${THB_CONTRACT_ADDRESS}"
echo " - Vault Contract     : ${VAULT_CONTRACT_ADDRESS}"
echo " - Login              : owner@shop.example / correct-horse-battery-staple"
echo "=================================================================="

wait -n "${BESU_PID}" "${VAULT_PID}" "${KMS_PID}" "${API_PID}" "${WORKER_PID}" "${INDEXER_PID}"
EXIT_CODE=$?
echo "[sandbox] A child process exited with code ${EXIT_CODE}; stopping container..."
shutdown
