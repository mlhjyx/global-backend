SET lock_timeout = '3s';
-- P8 synthetic negative fixture: deny the operation an authorized worker needs.
REVOKE EXECUTE ON FUNCTION begin_site_build_provider_wire_v1(UUID, UUID, UUID) FROM runtime_worker;
