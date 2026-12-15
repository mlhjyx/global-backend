-- PG16 对已持久化的表重复 SET LOGGED 虽不重写，仍会申请 ACCESS EXCLUSIVE。
-- 先查目录跳过已转换的表。仍为 UNLOGGED 的表会整表重写并重建索引，
-- 排他锁持有至事务结束。大库须预留维护窗口、磁盘与 WAL 空间，可提前逐表转换。
-- 先转外键引用的父表，再转子表。sync_run 已持久化，保留原账目和字段。
DO $$
DECLARE
  target regclass;
BEGIN
  SET LOCAL lock_timeout = '5s';
  FOREACH target IN ARRAY ARRAY[
    'patent.assignee_dict'::regclass,
    'patent.benchmark_anchor'::regclass,
    'patent.citation_edge'::regclass,
    'patent.corporate_publication_recall'::regclass,
    'patent.data_generation'::regclass,
    'patent.publication'::regclass,
    'patent.publication_assignee'::regclass,
    'patent.publication_inventor'::regclass,
    'patent.publication_research'::regclass
  ] LOOP
    IF (SELECT relpersistence FROM pg_class WHERE oid = target) = 'u' THEN
      EXECUTE format('ALTER TABLE %s SET LOGGED', target);
    END IF;
  END LOOP;
END
$$;
