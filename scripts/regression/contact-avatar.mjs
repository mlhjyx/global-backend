// Keep the repository allowlist and both test entry points on exactly the same files.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const avatarOffline = [
  'apps/api/scripts/test-website-avatar.mts',
  'apps/api/scripts/test-exa-avatar.mts',
  'apps/api/scripts/test-avatar-fetch.mts',
  'apps/api/scripts/test-backfill-contact-avatars.mts',
  'apps/api/scripts/test-backfill-linkedin-avatars.mts',
  'apps/api/scripts/test-avatar-refresh.mts',
];
export const avatarLifecycle = 'apps/api/scripts/test-avatar-lifecycle.mts';

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !['offline', 'lifecycle'].includes(mode)) {
    throw new Error('Expected offline or lifecycle');
  }
  const files = mode === 'offline' ? avatarOffline : [avatarLifecycle];
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=1', ...files], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    stdio: 'inherit',
    env: {
      ...(mode === 'lifecycle' ? { AVATAR_TEST_COMPILED: 'true' } : {}),
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
      NODE_ENV: 'test', DOTENV_CONFIG_PATH: '/dev/null', TSX_TSCONFIG_PATH: 'apps/api/tsconfig.json',
    },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
