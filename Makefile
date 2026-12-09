.PHONY: install db-up db-down migrate api worker indexer build check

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
