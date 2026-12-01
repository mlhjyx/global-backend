BEGIN;
SET LOCAL lock_timeout = '5s';

-- Prisma 的 @updatedAt 在每次更新 sanctions_source 时都会写 updated_at；
-- 20261202030000 只授予了四个业务列，补上 updated_at，否则客户 worker 的定时刷新必然报 42501。
GRANT UPDATE (updated_at) ON public.sanctions_source TO runtime_sanctions_refresh;

COMMIT;
