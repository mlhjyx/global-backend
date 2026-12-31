import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { candidateImages } from '../candidate-images.mjs';

const root = resolve(import.meta.dirname, '../..');
const execute = promisify(execFile);

export async function isolatedPostgres(t, purpose) {
  const dir = await mkdtemp(join(tmpdir(), 'gainos-' + purpose + '-'));
  const env = { PATH: process.env.PATH, HOME: dir, TMPDIR: dir, DOTENV_CONFIG_PATH: '/dev/null' };
  const ownerPassword = randomBytes(24).toString('hex');
  const appPassword = randomBytes(24).toString('hex');
  const name = 'gainos-' + purpose + '-' + randomUUID();
  const label = 'gainos.' + purpose + '=' + randomUUID();
  const run = async (cmd, args, extra = {}, stdin) => {
    const child = execute(cmd, args, {
      cwd: dir,
      env: { ...env, ...extra },
      timeout: 180000,
      encoding: 'utf8',
    });
    child.child.stdin?.on('error', () => {}).end(stdin);
    try {
      return (await child).stdout.trim();
    } catch (error) {
      const reason = (error.stderr || '')
        .replaceAll(ownerPassword, '[redacted]')
        .replaceAll(appPassword, '[redacted]');
      // The child error can include fixture credentials in stderr. Report only the redacted diagnostic.
      throw new Error(`${cmd} exited ${error.code}: ${reason.slice(-900)}`);
    }
  };
  const docker = (args, extra, input) =>
    run('docker', ['--host', 'unix:///var/run/docker.sock', ...args], extra, input);
  const container = {};
  t.after(async () => {
    try {
      const ids = await docker([
        'ps',
        '-a',
        '--no-trunc',
        '--filter',
        'label=' + label,
        '--filter',
        'name=^/' + name + '$',
        '--format',
        '{{.ID}}',
      ]);
      if (ids) {
        assert.match(ids, /^[a-f0-9]{64}$/u);
        if (container.id) assert.equal(ids, container.id);
        await docker(['rm', '-fv', ids]);
      }
      assert.equal(await docker(['ps', '-aq', '--filter', 'label=' + label]), '');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const image = candidateImages().postgres;
  await docker(['image', 'inspect', '--format', '{{.Id}}', image]);
  const id = await docker(
    [
      'create',
      '--pull=never',
      '--name',
      name,
      '--label',
      label,
      '--publish',
      '127.0.0.1::5432',
      '--tmpfs',
      '/var/lib/postgresql/data',
      '-e',
      'POSTGRES_USER=global',
      '-e',
      'POSTGRES_DB=global_test',
      '-e',
      'POSTGRES_PASSWORD',
      image,
    ],
    { POSTGRES_PASSWORD: ownerPassword },
  );
  container.id = id;
  assert.match(id, /^[a-f0-9]{64}$/u);
  await docker(['start', id]);
  const address = await docker(['port', id, '5432/tcp']);
  assert.match(address, /^127\.0\.0\.1:\d+$/u);
  await docker([
    'exec',
    id,
    'sh',
    '-ec',
    'for i in $(seq 1 80); do pg_isready -qh 127.0.0.1 -U global -d global_test && exit 0; sleep 0.2; done; exit 1',
  ]);
  const sql = (input) =>
    docker(
      ['exec', '-i', id, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-U', 'global', '-d', 'global_test'],
      {},
      input,
    );
  await sql(`CREATE ROLE app_user LOGIN PASSWORD '${appPassword}';`);
  const schema = join(root, 'packages/db/prisma');
  await copyFile(join(schema, 'schema.prisma'), join(dir, 'schema.prisma'));
  await symlink(join(schema, 'migrations'), join(dir, 'migrations'), 'dir');
  const ownerUrl = `postgresql://global:${ownerPassword}@${address}/global_test`;
  await run(
    process.execPath,
    [
      join(root, 'packages/db/node_modules/prisma/build/index.js'),
      'migrate',
      'deploy',
      '--schema',
      'schema.prisma',
    ],
    {
      DATABASE_URL: ownerUrl,
      CHECKPOINT_DISABLE: '1',
      PRISMA_HIDE_UPDATE_MESSAGE: '1',
    },
  );
  const expected = (await readdir(join(schema, 'migrations'), { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  const deployed = await sql(
    'SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL;',
  );
  assert.deepEqual(deployed.split('\n').sort(), expected);
  t.diagnostic(`Applied ${expected.length} migrations to disposable loopback database`);
  return { sql, ownerUrl, appUrl: `postgresql://app_user:${appPassword}@${address}/global_test` };
}
