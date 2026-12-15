.PHONY: install db-up db-down migrate api worker indexer build check \
	be0302-local-up be0302-local-test be0302-local-down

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
