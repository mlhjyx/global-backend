import { lstatSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
import { load } from 'js-yaml';

export function verifyManifest(file, pkg) {
  const { services } = load(readFileSync(file, 'utf8'));
  for (const [name, service] of Object.entries(services)) {
    if (service.network_mode === 'host' || (service.ports ?? []).some(p => typeof p === 'string'
      ? !/^127\.0\.0\.1:\d+:\d+(?:\/(?:tcp|udp))?$/.test(p)
      : p.host_ip !== '127.0.0.1')) throw new Error('Expected loopback ports for ' + name);
  }
  const { scripts } = JSON.parse(readFileSync(pkg, 'utf8'));
  for (const action of ['config', 'up', 'stop']) {
    const cmd = scripts['infra:ai-observability:' + action];
    if (!cmd?.includes('DOCKER_CONTEXT=default docker compose ') ||
        (action !== 'stop' && !cmd.startsWith('node scripts/check-observability.mjs --runtime && '))) {
      throw new Error('Invalid observability command: ' + action);
    }
  }
}

export function verifyRuntime(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error('Expected a regular mode 0600 environment file');
  const text = readFileSync(file, 'utf8');
  const parsed = parseEnv(text);
  for (const name of ['LANGFUSE_POSTGRES_PASSWORD', 'LANGFUSE_ENCRYPTION_KEY']) {
    const assignments = text.match(new RegExp('^\\s*(?:export\\s+)?' + name + '\\s*=', 'gm'));
    if (assignments?.length !== 1 || !/^[0-9a-f]{64}$/.test(parsed[name] ?? '') ||
      (process.env[name] !== undefined && process.env[name] !== parsed[name])) {
      throw new Error('Invalid or overridden observability field: ' + name);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyManifest('infra/ai-observability.compose.yml', 'package.json');
  if (process.argv.includes('--runtime')) verifyRuntime('.secrets/ai-observability.env');
}
