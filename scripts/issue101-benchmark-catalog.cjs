/** Read-only, repeatable-read public catalog identity snapshot for F.3.3B. */
const { createHash } = require('node:crypto');
const queries = Object.freeze({
  relations: `SELECT c.oid::text AS oid,c.relname,c.relkind,c.relpersistence,
    c.relowner::text AS owner,pg_catalog.pg_get_userbyid(c.relowner) AS owner_name
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' ORDER BY c.oid`,
  columns: `SELECT a.attrelid::text AS relation_oid,a.attnum,a.attname,
    a.atttypid::text AS type_oid,a.atttypmod,a.attnotnull,a.attisdropped,
    a.attcollation::text AS collation_oid,
    pg_catalog.pg_get_expr(d.adbin,d.adrelid) AS default_sql
    FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid=a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE n.nspname='public' AND a.attnum>0 ORDER BY a.attrelid,a.attnum`,
  constraints: `SELECT x.oid::text AS oid,x.conname,x.contype,
    x.conrelid::text AS relation_oid,x.contypid::text AS type_oid,
    pg_catalog.pg_get_constraintdef(x.oid,true) AS definition
    FROM pg_catalog.pg_constraint x LEFT JOIN pg_catalog.pg_class c ON c.oid=x.conrelid
    LEFT JOIN pg_catalog.pg_type t ON t.oid=x.contypid
    JOIN pg_catalog.pg_namespace n ON n.oid=COALESCE(c.relnamespace,t.typnamespace)
    WHERE n.nspname='public' ORDER BY x.oid`,
  triggers: `SELECT t.oid::text AS oid,t.tgrelid::text AS relation_oid,t.tgname,
    t.tgfoid::text AS routine_oid,t.tgenabled,
    pg_catalog.pg_get_triggerdef(t.oid,true) AS definition
    FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' ORDER BY t.oid`,
  routines: `SELECT p.oid::text AS oid,p.proname,p.prokind,p.proowner::text AS owner,
    p.proargtypes::text AS arg_types,p.prorettype::text AS return_type,
    pg_catalog.pg_get_functiondef(p.oid) AS definition
    FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='public' ORDER BY p.oid`,
  types: `SELECT t.oid::text AS oid,t.typname,t.typtype,t.typowner::text AS owner,
    t.typbasetype::text AS base_type,t.typarray::text AS array_type
    FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace
    WHERE n.nspname='public' ORDER BY t.oid`,
  enums: `SELECT e.enumtypid::text AS type_oid,e.enumsortorder::text AS sort_order,
    e.enumlabel FROM pg_catalog.pg_enum e JOIN pg_catalog.pg_type t ON t.oid=e.enumtypid
    JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace
    WHERE n.nspname='public' ORDER BY e.enumtypid,e.enumsortorder`,
  indexes: `SELECT i.indexrelid::text AS index_oid,i.indrelid::text AS table_oid,
    i.indisunique,i.indisprimary,i.indisvalid,
    pg_catalog.pg_get_indexdef(i.indexrelid) AS definition
    FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid=i.indrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='public' ORDER BY i.indexrelid`,
  dependencies: `SELECT d.classid::text,d.objid::text,d.objsubid,
    d.refclassid::text,d.refobjid::text,d.refobjsubid,d.deptype
    FROM pg_catalog.pg_depend d WHERE
      (d.classid='pg_catalog.pg_class'::regclass AND d.objid IN
        (SELECT oid FROM pg_catalog.pg_class WHERE relnamespace='public'::regnamespace)) OR
      (d.classid='pg_catalog.pg_type'::regclass AND d.objid IN
        (SELECT oid FROM pg_catalog.pg_type WHERE typnamespace='public'::regnamespace)) OR
      (d.classid='pg_catalog.pg_proc'::regclass AND d.objid IN
        (SELECT oid FROM pg_catalog.pg_proc WHERE pronamespace='public'::regnamespace))
    ORDER BY d.classid,d.objid,d.objsubid,d.refclassid,d.refobjid,d.refobjsubid,d.deptype`,
  operations: `SELECT
    (SELECT count(*)::int FROM pg_catalog.pg_namespace
      WHERE left(nspname,9)='issue101_') AS "operationSchemas",
    (SELECT count(*)::int FROM pg_catalog.pg_stat_activity
      WHERE left(application_name,9)='issue101_') AS "operationSessions"`,
});

const snapshot = async (read) => {
  const objects = {};
  for (const [name, sql] of Object.entries(queries)) {
    if (name !== 'operations') objects[name] = await read(sql);
  }
  const operations = (await read(queries.operations))[0];
  if (
    !operations ||
    !Number.isInteger(operations.operationSchemas) ||
    !Number.isInteger(operations.operationSessions)
  )
    throw Error('Invalid operation catalog evidence');
  return {
    sha256: createHash('sha256').update(JSON.stringify(objects)).digest('hex'),
    counts: Object.fromEntries(
      Object.entries(objects).map(([k, v]) => [k, v.length])
    ),
    ...operations,
  };
};
module.exports = { queries, snapshot };
