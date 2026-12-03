-- Wave P8: companion device command inbox (hosted phone/companion deepen).
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.companion_commands (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    device_id UUID NOT NULL REFERENCES __APP_SCHEMA__.companion_devices(id) ON DELETE CASCADE,
    kind VARCHAR(64) NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    created_by UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    delivered_at TIMESTAMPTZ,
    acked_at TIMESTAMPTZ,
    CONSTRAINT ck_companion_commands_status CHECK (status IN ('pending', 'delivered', 'acked', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS ix_companion_commands_device_pending
    ON __APP_SCHEMA__.companion_commands (device_id, status, created_at ASC)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS ix_companion_commands_org
    ON __APP_SCHEMA__.companion_commands (organization_id, created_at DESC);
