-- Rollback: ERC-1888 bridge support for certificates
-- Reverts the changes made in 20260701000000_erc1888_bridge.sql

DROP INDEX IF EXISTS public.idx_certificates_erc1888_issuance_status;

ALTER TABLE public.certificates
    DROP CONSTRAINT IF EXISTS certificates_erc1888_issuance_status_check;

ALTER TABLE public.certificates
    DROP COLUMN IF EXISTS erc1888_issued_at,
    DROP COLUMN IF EXISTS erc1888_tx_hash,
    DROP COLUMN IF EXISTS erc1888_issuance_status,
    DROP COLUMN IF EXISTS erc1888_token_id;
