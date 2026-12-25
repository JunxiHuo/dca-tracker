// A throwaway PostgreSQL cluster with every migration applied. It listens on a
// Unix socket in a private temp directory only, and is deleted on exit. It
// never reads project configuration, so it cannot reach a real database.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const env = { PATH: process.env.PATH, LC_ALL: 'C' };

/** What Supabase provides and the migrations rely on: roles, auth.users, auth.uid(). */
const SUPABASE_STUB = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema auth;
create table auth.users (id uuid primary key, email text);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema auth, public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
-- Runs one statement as the caller and reports its SQLSTATE, or 'ok'.
create schema probe;
create function probe.try(statement text) returns text language plpgsql as
  $$ begin execute statement; return 'ok'; exception when others then return sqlstate; end $$;
grant usage on schema probe to public;
`;

function findBin(): string | null {
  const debian = '/usr/lib/postgresql';
  const candidates = [
    spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' }).stdout?.trim(),
    ...(existsSync(debian) ? readdirSync(debian).sort().reverse().map((v) => join(debian, v, 'bin')) : []),
  ];
  return candidates.find((dir) => dir && existsSync(join(dir, 'initdb'))) ?? null;
}

export interface ScratchPostgres {
  /** Runs a script inside a transaction that is always rolled back; returns its output rows. */
  run: (sql: string) => string[];
}

export function startScratchPostgres(): ScratchPostgres | null {
  const bin = findBin();
  if (!bin) return null;
  const dir = mkdtempSync(join(tmpdir(), 'dca-pg-'));
  const data = join(dir, 'data');
  const tool = (name: string, args: string[]) => execFileSync(join(bin, name), args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
  process.on('exit', () => {
    spawnSync(join(bin, 'pg_ctl'), ['-D', data, '-m', 'immediate', 'stop'], { env });
    rmSync(dir, { recursive: true, force: true });
  });
  tool('initdb', ['-D', data, '-U', 'postgres', '--auth=trust', '--no-locale', '-E', 'UTF8']);
  tool('pg_ctl', ['-D', data, '-l', join(dir, 'log'), '-w', '-o', `-c listen_addresses='' -k ${dir} -c fsync=off`, 'start']);

  const psql = (sql: string) => {
    const out = spawnSync(join(bin, 'psql'), ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-h', dir, '-U', 'postgres', '-d', 'postgres', '-f', '-'],
      { env, input: sql, encoding: 'utf8', maxBuffer: 1 << 28 });
    if (out.status !== 0) throw new Error(out.stderr.split('\n').filter((l) => !l.includes('NOTICE')).join('\n'));
    return out.stdout.split('\n').filter(Boolean);
  };
  const migrations = join(root, 'supabase/migrations');
  const script = join(dir, 'migrate.sql');
  writeFileSync(script, SUPABASE_STUB + readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort()
    .map((f) => `begin;\n\\i ${join(migrations, f)}\ncommit;\n`).join(''));
  psql(`set client_min_messages = warning;\n\\i ${script}`);
  return { run: (sql) => psql(`begin;\n${sql}\nrollback;`) };
}
