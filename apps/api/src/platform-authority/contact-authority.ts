import { request } from 'node:https';
import { readMachineSecretFile } from './machine-token-runtime';

/** Reuse the worker's R4 mTLS origin and certificate only. No token, redirect, retry or cached grant. */
export async function requestContactAuthority(binding: Readonly<Record<string, string>>): Promise<unknown> {
  const { MACHINE_BOOTSTRAP_ENDPOINT: endpoint, MACHINE_BOOTSTRAP_CA_FILE: caFile,
    MACHINE_BOOTSTRAP_CERT_FILE: certFile, MACHINE_BOOTSTRAP_KEY_FILE: keyFile } = process.env;
  if (!endpoint || !caFile || !certFile || !keyFile) return null;
  let key: Buffer | undefined;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || endpoint !== url.origin + '/api/internal/v1/platform-machine-tokens') return null;
    url.pathname = '/api/internal/v1/discovery-contact-authority';
    const signal = AbortSignal.timeout(2000);
    const [ca, cert] = await Promise.all([readMachineSecretFile(caFile), readMachineSecretFile(certFile)]);
    key = await readMachineSecretFile(keyFile);
    signal.throwIfAborted();
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      const req = request(url, {
        method: 'POST', agent: false, ca, cert, key, rejectUnauthorized: true, minVersion: 'TLSv1.2', signal,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
      }, resolve);
      req.once('error', reject);
      req.end(JSON.stringify(binding));
    });
    if (response.statusCode !== 200 || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(response.headers['content-type'] ?? '')) {
      response.destroy();
      return null;
    }
    let body = '';
    for await (const chunk of response.setEncoding('utf8')) {
      body += chunk;
      if (body.length > 1024) return null;
    }
    return response.complete && !signal.aborted ? JSON.parse(body) : null;
  } catch {
    return null;
  } finally {
    key?.fill(0);
  }
}
