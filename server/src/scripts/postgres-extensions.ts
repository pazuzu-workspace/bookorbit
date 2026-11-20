type SqlExecutor = {
  query(sql: string): Promise<{ rows: Record<string, unknown>[] }>;
};

const REQUIRED_EXTENSIONS = ['uuid-ossp', 'pg_trgm', 'unaccent', 'vector'] as const;

const UNACCENT_FUNCTION_SQL = `
  CREATE OR REPLACE FUNCTION public.bookorbit_unaccent(value text)
  RETURNS text
  LANGUAGE sql
  IMMUTABLE
  PARALLEL SAFE
  STRICT
  AS $function$ SELECT public.unaccent('public.unaccent', value) $function$;
`;

async function isSuperuser(executor: SqlExecutor): Promise<boolean> {
  const result = await executor.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
  return result.rows[0]?.rolsuper === true;
}

async function assertExtensionsInstalled(executor: SqlExecutor): Promise<void> {
  const list = REQUIRED_EXTENSIONS.map((name) => `'${name}'`).join(', ');
  const result = await executor.query(`SELECT extname FROM pg_extension WHERE extname IN (${list})`);
  const installed = new Set(result.rows.map((row) => row.extname));
  const missing = REQUIRED_EXTENSIONS.filter((name) => !installed.has(name));

  if (missing.length > 0) {
    throw new Error(
      `Required PostgreSQL extensions are not installed: ${missing.join(', ')}. ` +
        'The database user is not a superuser, so they cannot be created automatically. ' +
        'Ask a superuser to run CREATE EXTENSION for each one, then retry.',
    );
  }
}

export async function installPostgresExtensions(executor: SqlExecutor): Promise<void> {
  if (await isSuperuser(executor)) {
    const createStatements = REQUIRED_EXTENSIONS.map((name) => `CREATE EXTENSION IF NOT EXISTS "${name}";`).join('\n');
    await executor.query(`${createStatements}\n${UNACCENT_FUNCTION_SQL}`);
    return;
  }

  await assertExtensionsInstalled(executor);
  await executor.query(UNACCENT_FUNCTION_SQL);
}
