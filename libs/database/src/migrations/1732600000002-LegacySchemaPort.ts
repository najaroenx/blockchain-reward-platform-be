import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Ported 1:1 from legacy-python/migrations/versions/0002_legacy_schema_port.py
 * (SQL captured via `alembic upgrade/downgrade --sql`, PostgreSQL dialect).
 */
export class LegacySchemaPort1732600000002 implements MigrationInterface {
  name = 'LegacySchemaPort1732600000002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE customer (
    id TEXT NOT NULL, 
    phone_e164 TEXT NOT NULL, 
    display_name TEXT, 
    status VARCHAR(40) DEFAULT 'PENDING_WALLET' NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    phone_verified_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    tel_hash BYTEA, 
    disabled_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_customer_status_enum CHECK (status IN ('PENDING_WALLET', 'ACTIVE', 'SUSPENDED', 'CLOSED')), 
    UNIQUE (phone_e164), 
    UNIQUE (tel_hash)
);`);
    await queryRunner.query(`CREATE TABLE merchant (
    id TEXT NOT NULL, 
    name TEXT NOT NULL, 
    status VARCHAR(40) DEFAULT 'PENDING' NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    activated_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_merchant_name_len CHECK (length(trim(name)) BETWEEN 1 AND 200), 
    CONSTRAINT ck_merchant_status_enum CHECK (status IN ('PENDING', 'ACTIVE', 'SUSPENDED', 'CLOSED')), 
    CONSTRAINT ck_merchant_active CHECK ((status = 'ACTIVE') = (activated_at IS NOT NULL))
);`);
    await queryRunner.query(`CREATE TABLE operation (
    id TEXT NOT NULL, 
    actor_scope TEXT NOT NULL, 
    kind VARCHAR(40) NOT NULL, 
    status VARCHAR(40) DEFAULT 'PENDING' NOT NULL, 
    subject_id TEXT, 
    payload JSON NOT NULL, 
    error_note TEXT, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    finalized_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_operation_kind_enum CHECK (kind IN ('MERCHANT_PROVISION', 'CUSTOMER_PROVISION', 'POINT_TYPE_CREATE', 'POINT_TRANSFER', 'COUPON_TYPE_CREATE', 'COUPON_ISSUE', 'COUPON_REDEEM', 'LISTING_CREATE', 'LISTING_DELETE', 'LISTING_BUY', 'THB_MINT')), 
    CONSTRAINT ck_operation_status_enum CHECK (status IN ('PENDING', 'SUBMITTED', 'CONFIRMED', 'FINALIZED', 'CHAIN_REVERTED', 'ORPHANED', 'MANUAL_REVIEW')), 
    CONSTRAINT ck_finalized_consistent CHECK ((status = 'FINALIZED') = (finalized_at IS NOT NULL))
);`);
    await queryRunner.query(`CREATE TABLE signer (
    address VARCHAR(42) NOT NULL, 
    key_ref TEXT NOT NULL, 
    next_nonce BIGINT DEFAULT '0' NOT NULL, 
    enabled BOOLEAN DEFAULT true NOT NULL, 
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (address), 
    CONSTRAINT ck_signer_address_len CHECK (length(address) = 42), 
    CONSTRAINT ck_signer_nonce_nonneg CHECK (next_nonce >= 0)
);`);
    await queryRunner.query(`CREATE TABLE wallet (
    id TEXT NOT NULL, 
    address VARCHAR(42) NOT NULL, 
    key_ref TEXT NOT NULL, 
    owner_kind VARCHAR(40) NOT NULL, 
    owner_id TEXT NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    kms_key_ref TEXT, 
    status VARCHAR(40) DEFAULT 'REQUESTED', 
    live_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_wallet_address_len CHECK (length(address) = 42), 
    CONSTRAINT ck_wallet_owner_enum CHECK (owner_kind IN ('MERCHANT', 'CUSTOMER', 'PLATFORM')), 
    CONSTRAINT ck_wallet_status_enum CHECK (status IN ('REQUESTED', 'LIVE', 'FAILED')), 
    CONSTRAINT ck_wallet_live CHECK ((status = 'LIVE') = (live_at IS NOT NULL)), 
    CONSTRAINT uq_wallet_owner UNIQUE (owner_kind, owner_id), 
    UNIQUE (address)
);`);
    await queryRunner.query(`CREATE TABLE fee_schedule (
    id TEXT NOT NULL, 
    bps INTEGER NOT NULL, 
    effective_from TIMESTAMP WITH TIME ZONE NOT NULL, 
    note TEXT, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_fee_bps_range CHECK (bps BETWEEN 0 AND 10000), 
    UNIQUE (effective_from)
);`);
    await queryRunner.query(`CREATE TABLE finality_config (
    id TEXT NOT NULL, 
    depth_blocks INTEGER NOT NULL, 
    effective_from TIMESTAMP WITH TIME ZONE NOT NULL, 
    note TEXT, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_finality_depth_range CHECK (depth_blocks BETWEEN 1 AND 1000), 
    UNIQUE (effective_from)
);`);
    await queryRunner.query(`CREATE TABLE raw_block (
    block_hash VARCHAR(66) NOT NULL, 
    block_number BIGINT NOT NULL, 
    parent_hash VARCHAR(66) NOT NULL, 
    timestamp TIMESTAMP WITH TIME ZONE NOT NULL, 
    tx_count INTEGER DEFAULT '0' NOT NULL, 
    orphaned_at TIMESTAMP WITH TIME ZONE, 
    read_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (block_hash), 
    CONSTRAINT ck_raw_block_hash_len CHECK (length(block_hash) = 66), 
    CONSTRAINT ck_raw_block_parent_len CHECK (length(parent_hash) = 66), 
    CONSTRAINT ck_raw_block_number_pos CHECK (block_number > 0), 
    CONSTRAINT ck_raw_block_tx_count_nonneg CHECK (tx_count >= 0), 
    CONSTRAINT ck_not_own_parent CHECK (block_hash <> parent_hash)
);`);
    await queryRunner.query(`CREATE TABLE indexer_cursor (
    id TEXT NOT NULL, 
    last_block BIGINT NOT NULL, 
    last_block_hash VARCHAR(66), 
    lease_owner TEXT, 
    lease_until TIMESTAMP WITH TIME ZONE, 
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    contract_address VARCHAR(42), 
    PRIMARY KEY (id), 
    CONSTRAINT ck_cursor_id CHECK (id = 'main'), 
    CONSTRAINT ck_cursor_last_block_nonneg CHECK (last_block >= 0), 
    CONSTRAINT ck_cursor_hash_len CHECK (last_block_hash IS NULL OR length(last_block_hash) = 66), 
    CONSTRAINT ck_cursor_contract_len CHECK (contract_address IS NULL OR length(contract_address) = 42), 
    CONSTRAINT ck_lease_pair CHECK ((lease_owner IS NULL) = (lease_until IS NULL)), 
    CONSTRAINT ck_cursor_hash CHECK ((last_block = 0) = (last_block_hash IS NULL))
);`);
    await queryRunner.query(`CREATE TABLE login_attempt (
    id TEXT NOT NULL, 
    identifier_hash VARCHAR(66) NOT NULL, 
    ip_hash VARCHAR(66) NOT NULL, 
    succeeded BOOLEAN NOT NULL, 
    failure_code TEXT, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_login_attempt_id_hash_len CHECK (length(identifier_hash) = 66), 
    CONSTRAINT ck_login_attempt_ip_hash_len CHECK (length(ip_hash) = 66), 
    CONSTRAINT ck_failure_code CHECK (succeeded = (failure_code IS NULL))
);`);
    await queryRunner.query(`CREATE TABLE login_lockout (
    identifier_hash VARCHAR(66) NOT NULL, 
    locked_until TIMESTAMP WITH TIME ZONE NOT NULL, 
    attempt_count INTEGER NOT NULL, 
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (identifier_hash), 
    CONSTRAINT ck_login_lockout_hash_len CHECK (length(identifier_hash) = 66), 
    CONSTRAINT ck_login_lockout_count_pos CHECK (attempt_count > 0)
);`);
    await queryRunner.query(`CREATE TABLE otp_challenge (
    id TEXT NOT NULL, 
    phone_e164 TEXT NOT NULL, 
    code_hash VARCHAR(66) NOT NULL, 
    pepper_ref TEXT NOT NULL, 
    status VARCHAR(40) DEFAULT 'PENDING' NOT NULL, 
    attempts INTEGER DEFAULT '0' NOT NULL, 
    max_attempts INTEGER DEFAULT '5' NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    verified_at TIMESTAMP WITH TIME ZONE, 
    consumed_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_otp_challenge_code_hash_len CHECK (length(code_hash) = 66), 
    CONSTRAINT ck_otp_challenge_status_enum CHECK (status IN ('PENDING', 'VERIFIED', 'CONSUMED', 'EXPIRED', 'LOCKED')), 
    CONSTRAINT ck_otp_challenge_attempts_nonneg CHECK (attempts >= 0), 
    CONSTRAINT ck_otp_challenge_max_attempts_range CHECK (max_attempts BETWEEN 1 AND 10), 
    CONSTRAINT ck_ch_verified CHECK ((verified_at IS NOT NULL) = (status IN ('VERIFIED','CONSUMED'))), 
    CONSTRAINT ck_ch_consumed CHECK ((consumed_at IS NOT NULL) = (status = 'CONSUMED')), 
    CONSTRAINT ck_ch_attempts CHECK (attempts <= max_attempts), 
    CONSTRAINT ck_ch_window CHECK (expires_at > created_at)
);`);
    await queryRunner.query(`CREATE TABLE phone_throttle (
    phone_e164 TEXT NOT NULL, 
    window_start TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    sent_count INTEGER DEFAULT '0' NOT NULL, 
    last_sent_at TIMESTAMP WITH TIME ZONE, 
    locked_until TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (phone_e164), 
    CONSTRAINT ck_phone_throttle_sent_count_nonneg CHECK (sent_count >= 0)
);`);
    await queryRunner.query(`CREATE TABLE projection_watermark (
    id BOOLEAN DEFAULT true NOT NULL, 
    last_block BIGINT NOT NULL, 
    last_block_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_watermark_single_row CHECK (id), 
    CONSTRAINT ck_watermark_last_block_nonneg CHECK (last_block >= 0)
);`);
    await queryRunner.query(`CREATE TABLE reorg_log (
    id TEXT NOT NULL, 
    detected_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    fork_block BIGINT NOT NULL, 
    old_tip BIGINT NOT NULL, 
    depth INTEGER NOT NULL, 
    finality_depth INTEGER NOT NULL, 
    orphaned_events INTEGER NOT NULL, 
    outcome VARCHAR(40) NOT NULL, 
    note TEXT, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_reorg_fork_block_pos CHECK (fork_block > 0), 
    CONSTRAINT ck_reorg_depth_min CHECK (depth >= 1), 
    CONSTRAINT ck_reorg_orphaned_nonneg CHECK (orphaned_events >= 0), 
    CONSTRAINT ck_reorg_outcome_enum CHECK (outcome IN ('ROLLED_BACK', 'MANUAL_REVIEW')), 
    CONSTRAINT ck_depth_matches CHECK (depth = old_tip - fork_block + 1)
);`);
    await queryRunner.query(`CREATE TABLE thb_balance (
    account VARCHAR(40) NOT NULL, 
    account_id TEXT NOT NULL, 
    amount VARCHAR(78) DEFAULT '0' NOT NULL, 
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (account, account_id), 
    CONSTRAINT ck_thb_balance_account_enum CHECK (account IN ('CUSTOMER_THB', 'MERCHANT_THB', 'PLATFORM_THB', 'ISSUANCE'))
);`);
    await queryRunner.query(`CREATE TABLE psp_webhook (
    id TEXT NOT NULL, 
    provider TEXT NOT NULL, 
    provider_event_id TEXT NOT NULL, 
    event_type TEXT NOT NULL, 
    raw_body BYTEA NOT NULL, 
    signature TEXT NOT NULL, 
    signature_ok BOOLEAN NOT NULL, 
    received_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    processed_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT uq_psp_event UNIQUE (provider, provider_event_id)
);`);
    await queryRunner.query(`CREATE TABLE merchant_admin (
    id TEXT NOT NULL, 
    merchant_id TEXT NOT NULL, 
    email TEXT NOT NULL, 
    email_normalized TEXT NOT NULL, 
    password_hash TEXT NOT NULL, 
    display_name TEXT NOT NULL, 
    disabled_at TIMESTAMP WITH TIME ZONE, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    last_login_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_admin_email_normalized CHECK (email_normalized = lower(trim(email_normalized))), 
    CONSTRAINT ck_admin_password_hash CHECK (password_hash LIKE '$argon2id$%'), 
    FOREIGN KEY(merchant_id) REFERENCES merchant (id), 
    UNIQUE (email_normalized)
);`);
    await queryRunner.query(`CREATE TABLE point_type (
    id TEXT NOT NULL, 
    merchant_id TEXT NOT NULL, 
    name TEXT NOT NULL, 
    symbol TEXT NOT NULL, 
    decimals SMALLINT NOT NULL, 
    status VARCHAR(40) DEFAULT 'REQUESTED' NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    live_at TIMESTAMP WITH TIME ZONE, 
    retired_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_point_type_name_len CHECK (length(trim(name)) BETWEEN 1 AND 60), 
    CONSTRAINT ck_point_type_decimals_range CHECK (decimals BETWEEN 0 AND 30), 
    CONSTRAINT ck_point_type_status_enum CHECK (status IN ('REQUESTED', 'LIVE', 'FAILED', 'RETIRED')), 
    CONSTRAINT ck_point_type_live CHECK ((status = 'LIVE') = (live_at IS NOT NULL) OR status = 'RETIRED'), 
    CONSTRAINT ck_point_type_retired CHECK ((status = 'RETIRED') = (retired_at IS NOT NULL)), 
    FOREIGN KEY(merchant_id) REFERENCES merchant (id)
);`);
    await queryRunner.query(`CREATE TABLE coupon_type (
    id TEXT NOT NULL, 
    merchant_id TEXT NOT NULL, 
    name TEXT NOT NULL, 
    face_value VARCHAR(78) NOT NULL, 
    total_supply INTEGER NOT NULL, 
    status VARCHAR(40) DEFAULT 'REQUESTED' NOT NULL, 
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    live_at TIMESTAMP WITH TIME ZONE, 
    contract_address VARCHAR(42), 
    chain_type_id VARCHAR(78), 
    PRIMARY KEY (id), 
    CONSTRAINT ck_coupon_type_name_len CHECK (length(trim(name)) BETWEEN 1 AND 120), 
    CONSTRAINT ck_coupon_type_supply_range CHECK (total_supply BETWEEN 1 AND 1000000), 
    CONSTRAINT ck_coupon_type_status_enum CHECK (status IN ('REQUESTED', 'LIVE', 'FAILED', 'RETIRED')), 
    CONSTRAINT ck_coupon_type_contract_len CHECK (contract_address IS NULL OR length(contract_address) = 42), 
    CONSTRAINT ck_coupon_type_expiry CHECK (expires_at > created_at), 
    CONSTRAINT ck_coupon_type_live CHECK ((status = 'LIVE') = (live_at IS NOT NULL) OR status = 'RETIRED'), 
    CONSTRAINT uq_coupon_type_chain UNIQUE (contract_address, chain_type_id), 
    FOREIGN KEY(merchant_id) REFERENCES merchant (id)
);`);
    await queryRunner.query(`CREATE TABLE webhook_endpoint (
    id TEXT NOT NULL, 
    merchant_id TEXT NOT NULL, 
    url TEXT NOT NULL, 
    secret_ref TEXT NOT NULL, 
    event_types JSON NOT NULL, 
    status VARCHAR(40) DEFAULT 'ACTIVE' NOT NULL, 
    max_attempts INTEGER DEFAULT '6' NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_https_only CHECK (url NOT LIKE 'http://%'), 
    CONSTRAINT ck_webhook_endpoint_status_enum CHECK (status IN ('ACTIVE', 'PAUSED', 'DISABLED')), 
    CONSTRAINT ck_webhook_endpoint_max_attempts_range CHECK (max_attempts BETWEEN 1 AND 12), 
    FOREIGN KEY(merchant_id) REFERENCES merchant (id)
);`);
    await queryRunner.query(`CREATE TABLE thb_deposit (
    id TEXT NOT NULL, 
    holder_kind VARCHAR(40) NOT NULL, 
    holder_id TEXT NOT NULL, 
    provider TEXT NOT NULL, 
    provider_ref TEXT NOT NULL, 
    amount_satang BIGINT NOT NULL, 
    amount_base VARCHAR(78) NOT NULL, 
    status VARCHAR(40) DEFAULT 'PENDING_PAYMENT' NOT NULL, 
    webhook_id TEXT, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    confirmed_at TIMESTAMP WITH TIME ZONE, 
    minted_at TIMESTAMP WITH TIME ZONE, 
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_thb_deposit_holder_kind_enum CHECK (holder_kind IN ('MERCHANT', 'CUSTOMER')), 
    CONSTRAINT ck_thb_deposit_satang_pos CHECK (amount_satang > 0), 
    CONSTRAINT ck_thb_deposit_status_enum CHECK (status IN ('PENDING_PAYMENT', 'CONFIRMED', 'MINTED', 'REVERSED', 'FAILED', 'EXPIRED')), 
    CONSTRAINT ck_dep_confirmed CHECK ((confirmed_at IS NOT NULL) = (status IN ('CONFIRMED','MINTED','REVERSED'))), 
    CONSTRAINT ck_dep_minted CHECK ((minted_at IS NOT NULL) = (status IN ('MINTED','REVERSED'))), 
    CONSTRAINT ck_dep_needs_webhook CHECK (status IN ('PENDING_PAYMENT','FAILED','EXPIRED') OR webhook_id IS NOT NULL), 
    CONSTRAINT uq_deposit_provider_ref UNIQUE (provider, provider_ref), 
    FOREIGN KEY(webhook_id) REFERENCES psp_webhook (id)
);`);
    await queryRunner.query(`CREATE TABLE otp_attempt (
    id TEXT NOT NULL, 
    challenge_id TEXT NOT NULL, 
    attempt_no INTEGER NOT NULL, 
    result VARCHAR(40) NOT NULL, 
    ip_hash VARCHAR(66), 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_otp_attempt_no_min CHECK (attempt_no >= 1), 
    CONSTRAINT ck_otp_attempt_result_enum CHECK (result IN ('OK', 'WRONG_CODE', 'EXPIRED', 'LOCKED', 'ALREADY_USED')), 
    CONSTRAINT ck_otp_attempt_ip_hash_len CHECK (ip_hash IS NULL OR length(ip_hash) = 66), 
    CONSTRAINT uq_attempt_no UNIQUE (challenge_id, attempt_no), 
    FOREIGN KEY(challenge_id) REFERENCES otp_challenge (id) ON DELETE CASCADE
);`);
    await queryRunner.query(`CREATE TABLE escrow (
    id TEXT NOT NULL, 
    chain_token_id VARCHAR(78) NOT NULL, 
    contract_address VARCHAR(42) NOT NULL, 
    seller_wallet_id TEXT NOT NULL, 
    buyer_wallet_id TEXT NOT NULL, 
    total_amount VARCHAR(78) NOT NULL, 
    remaining_amount VARCHAR(78) NOT NULL, 
    coupons_locked INTEGER NOT NULL, 
    coupons_redeemed INTEGER DEFAULT '0' NOT NULL, 
    active BOOLEAN DEFAULT true NOT NULL, 
    locked_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_escrow_contract_len CHECK (length(contract_address) = 42), 
    CONSTRAINT ck_escrow_locked_pos CHECK (coupons_locked > 0), 
    CONSTRAINT ck_escrow_redeemed_nonneg CHECK (coupons_redeemed >= 0), 
    CONSTRAINT ck_escrow_count CHECK (coupons_redeemed <= coupons_locked), 
    FOREIGN KEY(seller_wallet_id) REFERENCES wallet (id), 
    FOREIGN KEY(buyer_wallet_id) REFERENCES wallet (id)
);`);
    await queryRunner.query(`CREATE TABLE chain_event (
    id TEXT NOT NULL, 
    block_number BIGINT NOT NULL, 
    block_hash VARCHAR(66) NOT NULL, 
    tx_hash VARCHAR(66) NOT NULL, 
    log_index INTEGER NOT NULL, 
    address VARCHAR(42) NOT NULL, 
    topic0 VARCHAR(66) NOT NULL, 
    topics JSON NOT NULL, 
    data BYTEA NOT NULL, 
    block_timestamp TIMESTAMP WITH TIME ZONE NOT NULL, 
    event_name VARCHAR(40) DEFAULT 'UNKNOWN' NOT NULL, 
    args JSON, 
    operation_id TEXT, 
    applied_at TIMESTAMP WITH TIME ZONE, 
    orphaned_at TIMESTAMP WITH TIME ZONE, 
    finalized_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_chain_event_tx_hash_len CHECK (length(tx_hash) = 66), 
    CONSTRAINT ck_chain_event_log_index_nonneg CHECK (log_index >= 0), 
    CONSTRAINT ck_chain_event_address_len CHECK (length(address) = 42), 
    CONSTRAINT ck_chain_event_topic0_len CHECK (length(topic0) = 66), 
    CONSTRAINT ck_chain_event_name_enum CHECK (event_name IN ('CouponTransfer', 'PointTransfer', 'CouponRedeemed', 'UNKNOWN')), 
    CONSTRAINT ck_known_has_args CHECK (event_name = 'UNKNOWN' OR args IS NOT NULL), 
    CONSTRAINT ck_orphan_not_applied CHECK (orphaned_at IS NULL OR applied_at IS NULL), 
    CONSTRAINT uq_chain_event UNIQUE (tx_hash, log_index), 
    FOREIGN KEY(block_hash) REFERENCES raw_block (block_hash), 
    FOREIGN KEY(operation_id) REFERENCES operation (id)
);`);
    await queryRunner.query(`CREATE TABLE customer_session (
    id TEXT NOT NULL, 
    customer_id TEXT NOT NULL, 
    token_hash VARCHAR(66) NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    revoked_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_customer_session_hash_len CHECK (length(token_hash) = 66), 
    CONSTRAINT ck_session_window CHECK (expires_at > created_at), 
    FOREIGN KEY(customer_id) REFERENCES customer (id), 
    UNIQUE (token_hash)
);`);
    await queryRunner.query(`CREATE TABLE idempotency_key (
    id TEXT NOT NULL, 
    scope TEXT NOT NULL, 
    key TEXT NOT NULL, 
    fingerprint VARCHAR(66) NOT NULL, 
    operation_id TEXT, 
    response_status INTEGER, 
    response_body JSON, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_idem_key_len CHECK (length(key) BETWEEN 8 AND 255), 
    CONSTRAINT ck_idem_fingerprint_len CHECK (length(fingerprint) = 66), 
    CONSTRAINT uq_idem UNIQUE (scope, key), 
    FOREIGN KEY(operation_id) REFERENCES operation (id)
);`);
    await queryRunner.query(`CREATE TABLE reservation (
    id TEXT NOT NULL, 
    operation_id TEXT NOT NULL, 
    subject_type VARCHAR(40) NOT NULL, 
    subject_id TEXT NOT NULL, 
    amount VARCHAR(78) NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    released_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_reservation_subject_enum CHECK (subject_type IN ('POINT_BALANCE', 'COUPON_UNIT', 'LISTING', 'THB_BALANCE', 'ESCROW')), 
    FOREIGN KEY(operation_id) REFERENCES operation (id) ON DELETE CASCADE
);`);
    await queryRunner.query(`CREATE TABLE outbox (
    id TEXT NOT NULL, 
    operation_id TEXT NOT NULL, 
    topic TEXT NOT NULL, 
    payload JSON NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    sent_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    FOREIGN KEY(operation_id) REFERENCES operation (id) ON DELETE CASCADE
);`);
    await queryRunner.query(`CREATE TABLE operation_event (
    id TEXT NOT NULL, 
    operation_id TEXT NOT NULL, 
    seq INTEGER NOT NULL, 
    from_status VARCHAR(40), 
    to_status VARCHAR(40) NOT NULL, 
    actor VARCHAR(40) DEFAULT 'SYSTEM' NOT NULL, 
    tx_hash VARCHAR(66), 
    metadata JSON NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_operation_event_seq_min CHECK (seq >= 1), 
    CONSTRAINT ck_operation_event_actor_enum CHECK (actor IN ('SYSTEM', 'MERCHANT_ADMIN', 'CUSTOMER', 'PLATFORM_ADMIN')), 
    CONSTRAINT ck_operation_event_tx_hash_len CHECK (tx_hash IS NULL OR length(tx_hash) = 66), 
    CONSTRAINT ck_first_event CHECK ((seq = 1) = (from_status IS NULL)), 
    CONSTRAINT uq_opevent_seq UNIQUE (operation_id, seq), 
    FOREIGN KEY(operation_id) REFERENCES operation (id) ON DELETE CASCADE
);`);
    await queryRunner.query(`CREATE TABLE operation_step (
    id TEXT NOT NULL, 
    operation_id TEXT NOT NULL, 
    step_index INTEGER NOT NULL, 
    name TEXT NOT NULL, 
    recipient_count INTEGER DEFAULT '1' NOT NULL, 
    signer_address VARCHAR(42), 
    nonce BIGINT, 
    raw_tx BYTEA, 
    tx_hash VARCHAR(66), 
    status VARCHAR(40) DEFAULT 'PENDING' NOT NULL, 
    submitted_at TIMESTAMP WITH TIME ZONE, 
    confirmed_at TIMESTAMP WITH TIME ZONE, 
    finalized_at TIMESTAMP WITH TIME ZONE, 
    mint_count INTEGER DEFAULT '1', 
    PRIMARY KEY (id), 
    CONSTRAINT ck_operation_step_index_min CHECK (step_index >= 1), 
    CONSTRAINT ck_operation_step_recipients_range CHECK (recipient_count BETWEEN 1 AND 100), 
    CONSTRAINT ck_operation_step_nonce_nonneg CHECK (nonce IS NULL OR nonce >= 0), 
    CONSTRAINT ck_operation_step_tx_hash_len CHECK (tx_hash IS NULL OR length(tx_hash) = 66), 
    CONSTRAINT ck_operation_step_status_enum CHECK (status IN ('PENDING', 'SUBMITTED', 'CONFIRMED', 'FINALIZED', 'CHAIN_REVERTED', 'ORPHANED')), 
    CONSTRAINT ck_operation_step_mint_count_range CHECK (mint_count BETWEEN 1 AND 500), 
    CONSTRAINT ck_rawtx_before_broadcast CHECK (status = 'PENDING' OR raw_tx IS NOT NULL), 
    CONSTRAINT uq_step_order UNIQUE (operation_id, step_index), 
    CONSTRAINT uq_step_name UNIQUE (operation_id, name), 
    FOREIGN KEY(operation_id) REFERENCES operation (id) ON DELETE CASCADE, 
    FOREIGN KEY(signer_address) REFERENCES signer (address)
);`);
    await queryRunner.query(`CREATE TABLE point_balance (
    point_type_id TEXT NOT NULL, 
    holder_kind VARCHAR(40) NOT NULL, 
    holder_id TEXT NOT NULL, 
    amount VARCHAR(78) NOT NULL, 
    as_of_block BIGINT NOT NULL, 
    PRIMARY KEY (point_type_id, holder_kind, holder_id), 
    CONSTRAINT ck_point_balance_holder_kind_enum CHECK (holder_kind IN ('MERCHANT', 'CUSTOMER')), 
    FOREIGN KEY(point_type_id) REFERENCES point_type (id)
);`);
    await queryRunner.query(`CREATE TABLE point_type_chain (
    point_type_id TEXT NOT NULL, 
    contract_address VARCHAR(42) NOT NULL, 
    deployed_block BIGINT NOT NULL, 
    deployed_tx_hash VARCHAR(66) NOT NULL, 
    genesis_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    epoch_seconds INTEGER NOT NULL, 
    validity_epochs INTEGER NOT NULL, 
    applied_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (point_type_id), 
    CONSTRAINT ck_point_chain_contract_len CHECK (length(contract_address) = 42), 
    CONSTRAINT ck_point_chain_block_pos CHECK (deployed_block > 0), 
    CONSTRAINT ck_point_chain_tx_hash_len CHECK (length(deployed_tx_hash) = 66), 
    CONSTRAINT ck_point_chain_epoch_pos CHECK (epoch_seconds > 0), 
    CONSTRAINT ck_point_chain_validity_pos CHECK (validity_epochs > 0), 
    FOREIGN KEY(point_type_id) REFERENCES point_type (id), 
    UNIQUE (contract_address)
);`);
    await queryRunner.query(`CREATE TABLE point_balance_bucket (
    id TEXT NOT NULL, 
    point_type_id TEXT NOT NULL, 
    holder_kind VARCHAR(40) NOT NULL, 
    holder_id TEXT NOT NULL, 
    epoch_index INTEGER NOT NULL, 
    amount VARCHAR(78) NOT NULL, 
    received_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_point_bucket_holder_kind_enum CHECK (holder_kind IN ('MERCHANT', 'CUSTOMER')), 
    CONSTRAINT ck_point_bucket_epoch_nonneg CHECK (epoch_index >= 0), 
    CONSTRAINT ck_bucket_expiry CHECK (expires_at > received_at), 
    CONSTRAINT uq_bucket UNIQUE (point_type_id, holder_kind, holder_id, epoch_index), 
    FOREIGN KEY(point_type_id) REFERENCES point_type (id)
);`);
    await queryRunner.query(`CREATE TABLE auth_session (
    id TEXT NOT NULL, 
    subject_kind VARCHAR(40) NOT NULL, 
    merchant_admin_id TEXT, 
    customer_id TEXT, 
    family_id TEXT NOT NULL, 
    refresh_token_hash VARCHAR(66) NOT NULL, 
    parent_id TEXT, 
    user_agent_hash BYTEA, 
    ip_hash BYTEA, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    used_at TIMESTAMP WITH TIME ZONE, 
    revoked_at TIMESTAMP WITH TIME ZONE, 
    revoked_reason VARCHAR(40), 
    PRIMARY KEY (id), 
    CONSTRAINT ck_auth_session_subject_kind_enum CHECK (subject_kind IN ('MERCHANT_ADMIN', 'CUSTOMER', 'PLATFORM_ADMIN')), 
    CONSTRAINT ck_auth_session_token_len CHECK (length(refresh_token_hash) = 66), 
    CONSTRAINT ck_subject_matches CHECK ((subject_kind = 'MERCHANT_ADMIN' AND merchant_admin_id IS NOT NULL) OR (subject_kind = 'CUSTOMER' AND customer_id IS NOT NULL)), 
    CONSTRAINT ck_one_subject CHECK ((CASE WHEN merchant_admin_id IS NOT NULL THEN 1 ELSE 0 END) + (CASE WHEN customer_id IS NOT NULL THEN 1 ELSE 0 END) = 1), 
    CONSTRAINT ck_expiry_after_create CHECK (expires_at > created_at), 
    CONSTRAINT ck_revoke_has_reason CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)), 
    FOREIGN KEY(merchant_admin_id) REFERENCES merchant_admin (id), 
    FOREIGN KEY(customer_id) REFERENCES customer (id), 
    UNIQUE (refresh_token_hash), 
    FOREIGN KEY(parent_id) REFERENCES auth_session (id)
);`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX uq_session_parent ON auth_session (parent_id) WHERE parent_id IS NOT NULL;`,
    );
    await queryRunner.query(`CREATE TABLE issue_batch (
    id TEXT NOT NULL, 
    coupon_type_id TEXT NOT NULL, 
    operation_id TEXT, 
    quantity INTEGER NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_issue_batch_quantity_range CHECK (quantity BETWEEN 1 AND 10000), 
    FOREIGN KEY(coupon_type_id) REFERENCES coupon_type (id), 
    FOREIGN KEY(operation_id) REFERENCES operation (id)
);`);
    await queryRunner.query(`CREATE TABLE ledger_entry (
    id TEXT NOT NULL, 
    operation_id TEXT NOT NULL, 
    entry_seq INTEGER NOT NULL, 
    account VARCHAR(40) NOT NULL, 
    account_id TEXT NOT NULL, 
    asset TEXT DEFAULT 'THB' NOT NULL, 
    amount VARCHAR(78) NOT NULL, 
    memo TEXT, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    point_type_id TEXT, 
    holder_kind VARCHAR(40), 
    holder_id TEXT, 
    direction VARCHAR(40), 
    chain_event_id TEXT, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_ledger_entry_seq_min CHECK (entry_seq >= 1), 
    CONSTRAINT ck_ledger_entry_account_enum CHECK (account IN ('CUSTOMER_THB', 'MERCHANT_THB', 'PLATFORM_THB', 'ISSUANCE')), 
    CONSTRAINT ck_ledger_entry_asset CHECK (asset = 'THB'), 
    CONSTRAINT ck_ledger_entry_holder_kind_enum CHECK (holder_kind IS NULL OR holder_kind IN ('MERCHANT', 'CUSTOMER')), 
    CONSTRAINT ck_ledger_entry_direction_enum CHECK (direction IS NULL OR direction IN ('DEBIT', 'CREDIT')), 
    CONSTRAINT uq_ledger_seq UNIQUE (operation_id, entry_seq), 
    FOREIGN KEY(operation_id) REFERENCES operation (id), 
    FOREIGN KEY(point_type_id) REFERENCES point_type (id)
);`);
    await queryRunner.query(`CREATE TABLE listing (
    id TEXT NOT NULL, 
    seller_kind VARCHAR(40) NOT NULL, 
    seller_id TEXT NOT NULL, 
    coupon_type_id TEXT NOT NULL, 
    unit_price VARCHAR(78) NOT NULL, 
    quantity INTEGER NOT NULL, 
    status VARCHAR(40) DEFAULT 'PENDING' NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    active_at TIMESTAMP WITH TIME ZONE, 
    closed_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_listing_seller_kind_enum CHECK (seller_kind IN ('MERCHANT', 'CUSTOMER')), 
    CONSTRAINT ck_listing_quantity_range CHECK (quantity BETWEEN 1 AND 500), 
    CONSTRAINT ck_listing_status_enum CHECK (status IN ('PENDING', 'ACTIVE', 'SOLD', 'DELISTED', 'FAILED')), 
    CONSTRAINT ck_listing_active CHECK ((status = 'ACTIVE') = (active_at IS NOT NULL) OR status IN ('SOLD','DELISTED')), 
    CONSTRAINT ck_listing_closed CHECK ((status IN ('SOLD','DELISTED')) = (closed_at IS NOT NULL)), 
    CONSTRAINT ck_listing_close_order CHECK (closed_at IS NULL OR closed_at >= active_at), 
    FOREIGN KEY(coupon_type_id) REFERENCES coupon_type (id)
);`);
    await queryRunner.query(`CREATE TABLE coupon_type_chain (
    coupon_type_id TEXT NOT NULL, 
    contract_address VARCHAR(42) NOT NULL, 
    chain_type_id VARCHAR(78) NOT NULL, 
    deployed_block BIGINT NOT NULL, 
    deployed_tx_hash VARCHAR(66) NOT NULL, 
    applied_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (coupon_type_id), 
    CONSTRAINT ck_coupon_type_chain_contract_len CHECK (length(contract_address) = 42), 
    CONSTRAINT ck_coupon_type_chain_block_pos CHECK (deployed_block > 0), 
    CONSTRAINT ck_coupon_type_chain_tx_hash_len CHECK (length(deployed_tx_hash) = 66), 
    CONSTRAINT uq_coupon_chain UNIQUE (contract_address, chain_type_id), 
    FOREIGN KEY(coupon_type_id) REFERENCES coupon_type (id)
);`);
    await queryRunner.query(`CREATE TABLE webhook_delivery (
    id TEXT NOT NULL, 
    endpoint_id TEXT NOT NULL, 
    operation_id TEXT NOT NULL, 
    event_seq INTEGER NOT NULL, 
    delivery_seq INTEGER NOT NULL, 
    event_type TEXT NOT NULL, 
    payload JSON NOT NULL, 
    signature TEXT NOT NULL, 
    signed_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    status VARCHAR(40) DEFAULT 'PENDING' NOT NULL, 
    attempt INTEGER DEFAULT '0' NOT NULL, 
    next_attempt_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    claimed_at TIMESTAMP WITH TIME ZONE, 
    sent_at TIMESTAMP WITH TIME ZONE, 
    dead_at TIMESTAMP WITH TIME ZONE, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    replay_of TEXT, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_webhook_delivery_event_seq_min CHECK (event_seq >= 1), 
    CONSTRAINT ck_webhook_delivery_delivery_seq_min CHECK (delivery_seq >= 1), 
    CONSTRAINT ck_webhook_delivery_status_enum CHECK (status IN ('PENDING', 'IN_FLIGHT', 'SENT', 'DEAD')), 
    CONSTRAINT ck_webhook_delivery_attempt_nonneg CHECK (attempt >= 0), 
    CONSTRAINT ck_delivery_sent CHECK ((status = 'SENT') = (sent_at IS NOT NULL)), 
    CONSTRAINT ck_delivery_dead CHECK ((status = 'DEAD') = (dead_at IS NOT NULL)), 
    CONSTRAINT ck_delivery_claim CHECK (status <> 'IN_FLIGHT' OR claimed_at IS NOT NULL), 
    CONSTRAINT ck_no_self_replay CHECK (replay_of IS NULL OR replay_of <> id), 
    CONSTRAINT uq_delivery_seq UNIQUE (endpoint_id, operation_id, delivery_seq), 
    FOREIGN KEY(endpoint_id) REFERENCES webhook_endpoint (id), 
    FOREIGN KEY(operation_id) REFERENCES operation (id), 
    FOREIGN KEY(replay_of) REFERENCES webhook_delivery (id)
);`);
    await queryRunner.query(`CREATE TABLE deposit_reversal (
    id TEXT NOT NULL, 
    deposit_id TEXT NOT NULL, 
    webhook_id TEXT NOT NULL, 
    operation_id TEXT NOT NULL, 
    amount_base VARCHAR(78) NOT NULL, 
    available_at_reversal VARCHAR(78) NOT NULL, 
    outcome VARCHAR(40) NOT NULL, 
    note TEXT, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_deposit_reversal_outcome_enum CHECK (outcome IN ('BURNED', 'MANUAL_REVIEW')), 
    UNIQUE (deposit_id), 
    FOREIGN KEY(deposit_id) REFERENCES thb_deposit (id), 
    FOREIGN KEY(webhook_id) REFERENCES psp_webhook (id), 
    FOREIGN KEY(operation_id) REFERENCES operation (id)
);`);
    await queryRunner.query(`CREATE TABLE thb_mint (
    deposit_id TEXT NOT NULL, 
    operation_id TEXT NOT NULL, 
    amount_base VARCHAR(78) NOT NULL, 
    to_account VARCHAR(40) NOT NULL, 
    to_account_id TEXT NOT NULL, 
    chain_event_id TEXT, 
    tx_hash VARCHAR(66), 
    minted_block BIGINT, 
    applied_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (deposit_id), 
    CONSTRAINT ck_thb_mint_to_account_enum CHECK (to_account IN ('CUSTOMER_THB', 'MERCHANT_THB', 'PLATFORM_THB', 'ISSUANCE')), 
    CONSTRAINT ck_thb_mint_tx_hash_len CHECK (tx_hash IS NULL OR length(tx_hash) = 66), 
    CONSTRAINT ck_thb_mint_block_pos CHECK (minted_block IS NULL OR minted_block > 0), 
    CONSTRAINT ck_mint_applied CHECK ((applied_at IS NULL) = (chain_event_id IS NULL)), 
    CONSTRAINT uq_mint_operation UNIQUE (operation_id), 
    FOREIGN KEY(deposit_id) REFERENCES thb_deposit (id), 
    FOREIGN KEY(operation_id) REFERENCES operation (id), 
    FOREIGN KEY(chain_event_id) REFERENCES chain_event (id)
);`);
    await queryRunner.query(`CREATE TABLE expiry_notice (
    id TEXT NOT NULL, 
    bucket_id TEXT NOT NULL, 
    threshold_days INTEGER NOT NULL, 
    notified_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    channel VARCHAR(40) NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_expiry_notice_threshold CHECK (threshold_days IN (30, 7, 1)), 
    CONSTRAINT ck_expiry_notice_channel_enum CHECK (channel IN ('PUSH', 'EMAIL', 'SMS')), 
    CONSTRAINT uq_notice UNIQUE (bucket_id, threshold_days), 
    FOREIGN KEY(bucket_id) REFERENCES point_balance_bucket (id) ON DELETE CASCADE
);`);
    await queryRunner.query(`CREATE TABLE auth_event (
    id TEXT NOT NULL, 
    subject_kind VARCHAR(40), 
    subject_id TEXT, 
    kind TEXT NOT NULL, 
    session_id TEXT, 
    ip_hash BYTEA, 
    metadata JSON NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_auth_event_subject_kind_enum CHECK (subject_kind IS NULL OR subject_kind IN ('MERCHANT_ADMIN', 'CUSTOMER', 'PLATFORM_ADMIN')), 
    FOREIGN KEY(session_id) REFERENCES auth_session (id)
);`);
    await queryRunner.query(`CREATE TABLE coupon_code (
    id TEXT NOT NULL, 
    coupon_type_id TEXT NOT NULL, 
    code_hash VARCHAR(66) NOT NULL, 
    code_ref VARCHAR(66) NOT NULL, 
    state VARCHAR(40) DEFAULT 'ISSUED' NOT NULL, 
    holder_kind VARCHAR(40), 
    holder_id TEXT, 
    issue_batch_id TEXT, 
    issued_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    held_at TIMESTAMP WITH TIME ZONE, 
    redeemed_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_coupon_code_hash_len CHECK (length(code_hash) = 66), 
    CONSTRAINT ck_coupon_code_ref_len CHECK (length(code_ref) = 66), 
    CONSTRAINT ck_coupon_code_state_enum CHECK (state IN ('ISSUED', 'HELD', 'REDEEMED', 'EXPIRED', 'VOIDED')), 
    CONSTRAINT ck_coupon_code_holder_kind_enum CHECK (holder_kind IS NULL OR holder_kind IN ('MERCHANT', 'CUSTOMER')), 
    CONSTRAINT ck_code_holder CHECK ((holder_kind IS NULL) = (holder_id IS NULL)), 
    CONSTRAINT ck_code_held CHECK (state <> 'HELD' OR holder_id IS NOT NULL), 
    CONSTRAINT ck_code_redeemed CHECK ((state = 'REDEEMED') = (redeemed_at IS NOT NULL)), 
    FOREIGN KEY(coupon_type_id) REFERENCES coupon_type (id), 
    UNIQUE (code_hash), 
    UNIQUE (code_ref), 
    FOREIGN KEY(issue_batch_id) REFERENCES issue_batch (id)
);`);
    await queryRunner.query(
      `CREATE INDEX ix_code_type_state ON coupon_code (coupon_type_id, state);`,
    );
    await queryRunner.query(`CREATE TABLE listing_chain (
    listing_id TEXT NOT NULL, 
    contract_address VARCHAR(42) NOT NULL, 
    chain_listing_id VARCHAR(78) NOT NULL, 
    created_block BIGINT NOT NULL, 
    created_tx_hash VARCHAR(66) NOT NULL, 
    closed_block BIGINT, 
    closed_tx_hash VARCHAR(66), 
    close_reason VARCHAR(40), 
    applied_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    PRIMARY KEY (listing_id), 
    CONSTRAINT ck_listing_chain_contract_len CHECK (length(contract_address) = 42), 
    CONSTRAINT ck_listing_chain_created_block_pos CHECK (created_block > 0), 
    CONSTRAINT ck_listing_chain_created_tx_len CHECK (length(created_tx_hash) = 66), 
    CONSTRAINT ck_listing_chain_closed_block_pos CHECK (closed_block IS NULL OR closed_block > 0), 
    CONSTRAINT ck_listing_chain_closed_tx_len CHECK (closed_tx_hash IS NULL OR length(closed_tx_hash) = 66), 
    CONSTRAINT ck_listing_chain_close_reason_enum CHECK (close_reason IS NULL OR close_reason IN ('CANCELLED', 'SOLD')), 
    CONSTRAINT ck_chain_close CHECK ((close_reason IS NULL) = (closed_block IS NULL) AND (close_reason IS NULL) = (closed_tx_hash IS NULL)), 
    CONSTRAINT ck_chain_close_order CHECK (closed_block IS NULL OR closed_block >= created_block), 
    CONSTRAINT uq_listing_chain UNIQUE (contract_address, chain_listing_id), 
    FOREIGN KEY(listing_id) REFERENCES listing (id)
);`);
    await queryRunner.query(`CREATE TABLE purchase (
    id TEXT NOT NULL, 
    listing_id TEXT NOT NULL, 
    buyer_kind VARCHAR(40) NOT NULL, 
    buyer_id TEXT NOT NULL, 
    seller_kind VARCHAR(40) NOT NULL, 
    seller_id TEXT NOT NULL, 
    unit_price VARCHAR(78) NOT NULL, 
    quantity INTEGER NOT NULL, 
    total_price VARCHAR(78) NOT NULL, 
    fee_bps INTEGER NOT NULL, 
    fee_amount VARCHAR(78) NOT NULL, 
    net_to_seller VARCHAR(78) NOT NULL, 
    status VARCHAR(40) DEFAULT 'PENDING' NOT NULL, 
    operation_id TEXT NOT NULL, 
    created_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    settled_at TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_purchase_buyer_kind_enum CHECK (buyer_kind IN ('MERCHANT', 'CUSTOMER')), 
    CONSTRAINT ck_purchase_seller_kind_enum CHECK (seller_kind IN ('MERCHANT', 'CUSTOMER')), 
    CONSTRAINT ck_purchase_quantity_pos CHECK (quantity > 0), 
    CONSTRAINT ck_purchase_fee_bps_range CHECK (fee_bps BETWEEN 0 AND 10000), 
    CONSTRAINT ck_purchase_status_enum CHECK (status IN ('PENDING', 'SETTLED', 'FAILED')), 
    CONSTRAINT ck_purchase_settled CHECK ((status = 'SETTLED') = (settled_at IS NOT NULL)), 
    CONSTRAINT ck_no_self_trade CHECK (NOT (buyer_kind = seller_kind AND buyer_id = seller_id)), 
    FOREIGN KEY(listing_id) REFERENCES listing (id), 
    FOREIGN KEY(operation_id) REFERENCES operation (id)
);`);
    await queryRunner.query(`CREATE TABLE webhook_delivery_attempt (
    id TEXT NOT NULL, 
    delivery_id TEXT NOT NULL, 
    attempt INTEGER NOT NULL, 
    started_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    finished_at TIMESTAMP WITH TIME ZONE NOT NULL, 
    response_status INTEGER, 
    response_body TEXT, 
    error_note TEXT, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_webhook_attempt_min CHECK (attempt >= 1), 
    CONSTRAINT ck_attempt_time CHECK (finished_at >= started_at), 
    CONSTRAINT ck_webhook_attempt_response_range CHECK (response_status IS NULL OR response_status BETWEEN 100 AND 599), 
    CONSTRAINT ck_attempt_outcome CHECK ((response_status IS NULL) <> (error_note IS NULL)), 
    CONSTRAINT uq_attempt_seq UNIQUE (delivery_id, attempt), 
    FOREIGN KEY(delivery_id) REFERENCES webhook_delivery (id) ON DELETE CASCADE
);`);
    await queryRunner.query(`CREATE TABLE coupon_holding (
    id TEXT NOT NULL, 
    coupon_type_id TEXT NOT NULL, 
    holder_kind VARCHAR(40) NOT NULL, 
    holder_id TEXT NOT NULL, 
    quantity VARCHAR(78) NOT NULL, 
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT now() NOT NULL, 
    coupon_code_id TEXT, 
    chain_event_id TEXT, 
    applied_at TIMESTAMP WITH TIME ZONE DEFAULT now(), 
    as_of_block BIGINT, 
    as_of_time TIMESTAMP WITH TIME ZONE, 
    PRIMARY KEY (id), 
    CONSTRAINT ck_coupon_holding_holder_kind_enum CHECK (holder_kind IN ('MERCHANT', 'CUSTOMER')), 
    CONSTRAINT uq_holding UNIQUE (coupon_type_id, holder_kind, holder_id), 
    FOREIGN KEY(coupon_type_id) REFERENCES coupon_type (id), 
    FOREIGN KEY(coupon_code_id) REFERENCES coupon_code (id), 
    FOREIGN KEY(chain_event_id) REFERENCES chain_event (id)
);`);
    await queryRunner.query(`CREATE TABLE listing_item (
    id TEXT NOT NULL, 
    listing_id TEXT NOT NULL, 
    coupon_code_id TEXT NOT NULL, 
    PRIMARY KEY (id), 
    CONSTRAINT uq_item_in_listing UNIQUE (listing_id, coupon_code_id), 
    FOREIGN KEY(listing_id) REFERENCES listing (id) ON DELETE CASCADE, 
    FOREIGN KEY(coupon_code_id) REFERENCES coupon_code (id)
);`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE listing_item;`);
    await queryRunner.query(`DROP TABLE coupon_holding;`);
    await queryRunner.query(`DROP TABLE webhook_delivery_attempt;`);
    await queryRunner.query(`DROP TABLE purchase;`);
    await queryRunner.query(`DROP TABLE listing_chain;`);
    await queryRunner.query(`DROP TABLE coupon_code;`);
    await queryRunner.query(`DROP TABLE auth_event;`);
    await queryRunner.query(`DROP TABLE expiry_notice;`);
    await queryRunner.query(`DROP TABLE thb_mint;`);
    await queryRunner.query(`DROP TABLE deposit_reversal;`);
    await queryRunner.query(`DROP TABLE webhook_delivery;`);
    await queryRunner.query(`DROP TABLE coupon_type_chain;`);
    await queryRunner.query(`DROP TABLE listing;`);
    await queryRunner.query(`DROP TABLE ledger_entry;`);
    await queryRunner.query(`DROP TABLE issue_batch;`);
    await queryRunner.query(`DROP TABLE auth_session;`);
    await queryRunner.query(`DROP TABLE point_balance_bucket;`);
    await queryRunner.query(`DROP TABLE point_type_chain;`);
    await queryRunner.query(`DROP TABLE point_balance;`);
    await queryRunner.query(`DROP TABLE operation_step;`);
    await queryRunner.query(`DROP TABLE operation_event;`);
    await queryRunner.query(`DROP TABLE outbox;`);
    await queryRunner.query(`DROP TABLE reservation;`);
    await queryRunner.query(`DROP TABLE idempotency_key;`);
    await queryRunner.query(`DROP TABLE customer_session;`);
    await queryRunner.query(`DROP TABLE chain_event;`);
    await queryRunner.query(`DROP TABLE escrow;`);
    await queryRunner.query(`DROP TABLE otp_attempt;`);
    await queryRunner.query(`DROP TABLE thb_deposit;`);
    await queryRunner.query(`DROP TABLE webhook_endpoint;`);
    await queryRunner.query(`DROP TABLE coupon_type;`);
    await queryRunner.query(`DROP TABLE point_type;`);
    await queryRunner.query(`DROP TABLE merchant_admin;`);
    await queryRunner.query(`DROP TABLE psp_webhook;`);
    await queryRunner.query(`DROP TABLE thb_balance;`);
    await queryRunner.query(`DROP TABLE reorg_log;`);
    await queryRunner.query(`DROP TABLE projection_watermark;`);
    await queryRunner.query(`DROP TABLE phone_throttle;`);
    await queryRunner.query(`DROP TABLE otp_challenge;`);
    await queryRunner.query(`DROP TABLE login_lockout;`);
    await queryRunner.query(`DROP TABLE login_attempt;`);
    await queryRunner.query(`DROP TABLE indexer_cursor;`);
    await queryRunner.query(`DROP TABLE raw_block;`);
    await queryRunner.query(`DROP TABLE finality_config;`);
    await queryRunner.query(`DROP TABLE fee_schedule;`);
    await queryRunner.query(`DROP TABLE wallet;`);
    await queryRunner.query(`DROP TABLE signer;`);
    await queryRunner.query(`DROP TABLE operation;`);
    await queryRunner.query(`DROP TABLE merchant;`);
    await queryRunner.query(`DROP TABLE customer;`);
  }
}
