import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { load } from 'js-yaml';

// Reuse the repository pins without loading Compose overrides or .env files.
export function candidateImages() {
  const { services } = load(readFileSync(new URL('../docker-compose.yml', import.meta.url), 'utf8'));
  const image = (name, repository) => {
    const [tag, digest, ...extra] = services[name].image.split('@');
    assert.equal(tag.split(':')[0], repository);
    assert.equal(extra.length, 0);
    assert.match(digest, /^sha256:[0-9a-f]{64}$/u, 'candidate dependency requires a digest');
    return repository + '@' + digest;
  };
  return { postgres: image('postgres', 'pgvector/pgvector'), redis: image('redis', 'redis') };
}
