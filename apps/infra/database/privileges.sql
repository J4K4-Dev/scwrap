SELECT 'schema ' || nspname, nspowner::regrole::text, coalesce(nspacl::text, '')
FROM pg_namespace WHERE nspname IN ('bid_cbf', 'scwrap')
UNION ALL
SELECT 'relation ' || n.nspname || '.' || c.relname, c.relowner::regrole::text, coalesce(c.relacl::text, '')
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname IN ('bid_cbf', 'scwrap') AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
UNION ALL
SELECT 'default ' || defaclnamespace::regnamespace::text || ' ' || defaclobjtype::text, defaclrole::regrole::text, defaclacl::text
FROM pg_default_acl
UNION ALL
SELECT 'scwrap rights', current_user, concat_ws(',',
  'database:' || concat_ws('', CASE WHEN has_database_privilege(current_database(), 'CONNECT') THEN 'c' END,
    CASE WHEN has_database_privilege(current_database(), 'CREATE') THEN 'C' END,
    CASE WHEN has_database_privilege(current_database(), 'TEMPORARY') THEN 'T' END),
  'bid_cbf:' || concat_ws('', CASE WHEN has_schema_privilege('bid_cbf', 'USAGE') THEN 'U' END,
    CASE WHEN has_schema_privilege('bid_cbf', 'CREATE') THEN 'C' END),
  'public:' || concat_ws('', CASE WHEN has_schema_privilege('public', 'CREATE') THEN 'C' END),
  'memberships:' || (SELECT count(*) FROM pg_auth_members WHERE member = r.oid),
  'attributes:' || concat_ws('', CASE WHEN rolsuper THEN 's' END, CASE WHEN rolcreaterole THEN 'r' END,
    CASE WHEN rolcreatedb THEN 'd' END, CASE WHEN rolbypassrls THEN 'b' END, CASE WHEN rolreplication THEN 'p' END))
FROM pg_roles r WHERE rolname = current_user
ORDER BY 1;
