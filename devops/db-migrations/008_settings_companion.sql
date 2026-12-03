-- Wave P6: structured intelligence settings sections + hosted companion device pairing.
-- Schema: use __APP_SCHEMA__ (substituted by migrate-db.sh).

ALTER TABLE __APP_SCHEMA__.intelligence_settings
    ADD COLUMN IF NOT EXISTS engines JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS bot_defaults JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS usage_hooks JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS __APP_SCHEMA__.companion_devices (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES __APP_SCHEMA__.organizations(id) ON DELETE CASCADE,
    user_id UUID REFERENCES __APP_SCHEMA__.users(id) ON DELETE SET NULL,
    label VARCHAR(255) NOT NULL,
    platform VARCHAR(32) NOT NULL DEFAULT 'unknown',
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    pairing_code_hash VARCHAR(64),
    pairing_expires_at TIMESTAMPTZ,
    device_token_hash VARCHAR(64),
    device_info JSONB NOT NULL DEFAULT '{}'::jsonb,
    paired_at TIMESTAMPTZ,
    last_seen_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ck_companion_devices_status CHECK (status IN ('pending', 'paired', 'revoked')),
    CONSTRAINT ck_companion_devices_platform CHECK (
        platform IN ('ios', 'android', 'web', 'desktop', 'unknown')
    )
);

CREATE INDEX IF NOT EXISTS ix_companion_devices_org
    ON __APP_SCHEMA__.companion_devices (organization_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_companion_devices_pairing_code
    ON __APP_SCHEMA__.companion_devices (pairing_code_hash)
    WHERE pairing_code_hash IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_companion_devices_token
    ON __APP_SCHEMA__.companion_devices (device_token_hash)
    WHERE device_token_hash IS NOT NULL;
