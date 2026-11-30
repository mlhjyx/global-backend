SET lock_timeout = '3s';
-- Restore the baseline worker permission after the synthetic restriction.
GRANT EXECUTE ON FUNCTION begin_site_build_provider_wire_v1(UUID, UUID, UUID) TO runtime_worker;
