"""Add persisted worker leases and append retry events to the operation history."""

import sqlalchemy as sa
from alembic import op

revision = "0018_worker_attempt"
down_revision = "0017_feat14_indexer"
branch_labels = None
depends_on = None

PG_RETRY_AUDIT = """
CREATE FUNCTION f_worker_retry_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE operation_key text; current_status text; next_seq integer;
BEGIN
  SELECT operation.id, operation.status INTO STRICT operation_key, current_status
    FROM operation JOIN outbox ON outbox.operation_id = operation.id
   WHERE outbox.id = NEW.outbox_id FOR UPDATE OF operation;
  SELECT coalesce(max(seq), 0) + 1 INTO next_seq
    FROM operation_event WHERE operation_id = operation_key;
  INSERT INTO operation_event (id, operation_id, seq, from_status, to_status, metadata)
  VALUES (operation_key || '#' || next_seq, operation_key, next_seq, current_status,
          current_status, json_build_object('event', 'WORKER_RETRY', 'outbox_id', NEW.outbox_id,
            'attempt', NEW.attempt_no, 'error_type', NEW.error_type, 'retry_at', NEW.retry_at));
  RETURN NULL;
END $$;

CREATE TRIGGER trg_worker_retry_event
  AFTER UPDATE OF outcome ON worker_attempt
  FOR EACH ROW WHEN (OLD.outcome IS NULL AND NEW.outcome = 'RETRY')
  EXECUTE FUNCTION f_worker_retry_event();
"""


def upgrade() -> None:
    op.create_table(
        "worker_attempt",
        sa.Column("id", sa.Text(), primary_key=True),
        sa.Column(
            "outbox_id", sa.Text(), sa.ForeignKey("outbox.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("attempt_no", sa.Integer(), nullable=False),
        sa.Column("worker_id", sa.Text(), nullable=False),
        sa.Column(
            "started_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column("lease_until", sa.DateTime(timezone=True), nullable=False),
        sa.Column("finished_at", sa.DateTime(timezone=True)),
        sa.Column("outcome", sa.String(16)),
        sa.Column("retry_at", sa.DateTime(timezone=True)),
        sa.Column("error_type", sa.String(64)),
        sa.UniqueConstraint("outbox_id", "attempt_no", name="uq_worker_attempt_number"),
        sa.CheckConstraint("attempt_no > 0", name="ck_worker_attempt_number"),
        sa.CheckConstraint("outcome IN ('SUCCEEDED', 'RETRY')", name="ck_worker_attempt_outcome"),
        sa.CheckConstraint(
            "(finished_at IS NULL) = (outcome IS NULL)", name="ck_worker_attempt_completion"
        ),
        sa.CheckConstraint(
            "COALESCE(outcome = 'RETRY', false) = (retry_at IS NOT NULL AND error_type IS NOT NULL)"
            " AND (retry_at IS NULL) = (error_type IS NULL)",
            name="ck_worker_attempt_retry",
        ),
    )
    op.create_index(
        "uq_worker_attempt_active",
        "worker_attempt",
        ["outbox_id"],
        unique=True,
        postgresql_where=sa.text("finished_at IS NULL"),
        sqlite_where=sa.text("finished_at IS NULL"),
    )
    op.create_index(
        "ix_worker_outbox_pending",
        "outbox",
        ["created_at", "id"],
        postgresql_where=sa.text("sent_at IS NULL"),
        sqlite_where=sa.text("sent_at IS NULL"),
    )
    if op.get_bind().dialect.name == "postgresql":
        op.execute(PG_RETRY_AUDIT)


def downgrade() -> None:
    if op.get_bind().dialect.name == "postgresql":
        op.execute("DROP TRIGGER trg_worker_retry_event ON worker_attempt")
        op.execute("DROP FUNCTION f_worker_retry_event()")
    op.drop_index("ix_worker_outbox_pending", table_name="outbox")
    op.drop_table("worker_attempt")
