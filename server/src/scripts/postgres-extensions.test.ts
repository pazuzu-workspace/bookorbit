import { installPostgresExtensions } from './postgres-extensions';

const superuserResult = { rows: [{ rolsuper: true }] };
const regularUserResult = { rows: [{ rolsuper: false }] };

describe('installPostgresExtensions', () => {
  it('creates every extension required by application queries when the user is a superuser', async () => {
    const query = vi.fn().mockResolvedValueOnce(superuserResult).mockResolvedValueOnce({ rows: [] });

    await installPostgresExtensions({ query });

    expect(query).toHaveBeenCalledTimes(2);
    const statement = query.mock.calls[1]?.[0] as string;
    expect(statement).toContain('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
    expect(statement).toContain('CREATE EXTENSION IF NOT EXISTS "pg_trgm"');
    expect(statement).toContain('CREATE EXTENSION IF NOT EXISTS "unaccent"');
    expect(statement).toContain('CREATE EXTENSION IF NOT EXISTS "vector"');
    expect(statement).toContain('CREATE OR REPLACE FUNCTION public.bookorbit_unaccent(value text)');
    expect(statement).toContain("public.unaccent('public.unaccent', value)");
  });

  it('only verifies extensions and creates the function when the user is not a superuser', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce(regularUserResult)
      .mockResolvedValueOnce({
        rows: [{ extname: 'uuid-ossp' }, { extname: 'pg_trgm' }, { extname: 'unaccent' }, { extname: 'vector' }],
      })
      .mockResolvedValueOnce({ rows: [] });

    await installPostgresExtensions({ query });

    const statements = query.mock.calls.map((call) => call[0] as string);
    expect(statements.some((sql) => sql.includes('CREATE EXTENSION'))).toBe(false);
    expect(statements[2]).toContain('CREATE OR REPLACE FUNCTION public.bookorbit_unaccent(value text)');
  });

  it('throws listing missing extensions when the user is not a superuser', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce(regularUserResult)
      .mockResolvedValueOnce({ rows: [{ extname: 'pg_trgm' }, { extname: 'unaccent' }] });

    await expect(installPostgresExtensions({ query })).rejects.toThrow(/uuid-ossp, vector/);
    expect(query).toHaveBeenCalledTimes(2);
  });
});
