.PHONY: install db-up db-down migrate api worker indexer build check \
	be0302-local-up be0302-local-test be0302-local-down sandbox-build sandbox-up sandbox-down sandbox-reset

BE0302_LOCAL_COMPOSE = docker compose --env-file /dev/null -p brp-be0302-local -f compose.yaml -f compose.be0302-local.yaml

install:
	npm ci

db-up:
	docker compose up -d --wait postgres

db-down:
	docker compose down postgres

migrate:
	npm run migration:run

api:
	npm run start:dev -- api

worker:
	npm run start:dev -- worker

indexer:
	npm run start:dev -- indexer

build:
	npm run build:all

check:
	npm test

be0302-local-up:
	$(BE0302_LOCAL_COMPOSE) up -d --build --wait --wait-timeout 120 api

be0302-local-test: be0302-local-up
	$(BE0302_LOCAL_COMPOSE) exec -T api node /app/merchant-local/signup-smoke.cjs

be0302-local-down:
	$(BE0302_LOCAL_COMPOSE) down

sandbox-build:
	docker build -f Dockerfile.sandbox -t reward-platform-sandbox:local .

sandbox-up:
	docker compose -f compose.sandbox.yaml up -d --build

sandbox-down:
	docker compose -f compose.sandbox.yaml down

sandbox-reset:
	docker compose -f compose.sandbox.yaml down --volumes

.PHONY: local-chain-up local-chain-down local-backend-up local-backend-down local-coupon-test
LOCAL_CHAIN = docker compose --env-file /dev/null -f compose.chain.yaml
LOCAL_BACKEND = docker compose --env-file /dev/null -p reward-rustevm-v2 -f compose.yaml -f compose.local.yaml

local-chain-up:
	$(LOCAL_CHAIN) up -d --build chain

local-chain-down:
	$(LOCAL_CHAIN) down

local-backend-up:
	$(LOCAL_BACKEND) up -d --build --wait --wait-timeout 180 api worker indexer

local-backend-down:
	$(LOCAL_BACKEND) down

local-coupon-test:
	$(LOCAL_BACKEND) run --rm --no-deps bootstrap node sandbox/coupon-smoke.mjs
