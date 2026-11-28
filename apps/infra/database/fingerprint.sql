SET TimeZone = 'UTC';
SET DateStyle = 'ISO, MDY';
SET IntervalStyle = 'postgres';
SET extra_float_digits = 1;

SELECT format(
  $q$SELECT 'table %s', count(*), coalesce(sum(('x' || substr(h, 1, 16))::bit(64)::bigint::numeric), 0), coalesce(sum(('x' || substr(h, 17, 16))::bit(64)::bigint::numeric), 0) FROM (SELECT md5(r::text) AS h FROM %I.%I r) s$q$,
  n.nspname || '.' || c.relname, n.nspname, c.relname)
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN ('bid_cbf', 'scwrap') AND c.relkind IN ('r', 'p')
ORDER BY n.nspname, c.relname \gexec

SELECT 'sequence ' || schemaname || '.' || sequencename, last_value
FROM pg_sequences WHERE schemaname IN ('bid_cbf', 'scwrap') ORDER BY 1;

SELECT 'observations ' || source_id, count(*), min(row_id), max(row_id),
  count(*) FILTER (WHERE (raw_payload ->> '_mb_row_id')::bigint = row_id),
  md5(string_agg(md5(raw_payload::text), '' ORDER BY row_id))
FROM bid_cbf.transfer_observations WHERE source_id LIKE 'metabase:%'
GROUP BY source_id ORDER BY 1;

SELECT 'sources', count(*), md5(string_agg(r::text, E'\n' ORDER BY id))
FROM bid_cbf.sources r;
