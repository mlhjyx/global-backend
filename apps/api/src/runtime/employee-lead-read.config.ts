import { isIP } from 'node:net';
import { isAbsolute, normalize } from 'node:path';

export const EMPLOYEE_LEAD_AUTHORITY_PATH = '/api/internal/v1/employee-lead-authority';
export const EMPLOYEE_LEAD_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const EMPLOYEE_LEAD_AUTHORITY_TIMEOUT_MS = 2_000;

export interface EmployeeLeadReadConfig {
  readonly endpoint: string;
  readonly serverName: string;
  readonly clientCn: string;
  readonly caFile: string;
  readonly certFile: string;
  readonly keyFile: string;
}

function validFile(value: string | undefined): value is string {
  return !!value && isAbsolute(value) && value === value.trim() && normalize(value) === value && !value.includes('\0');
}

// Only the employee API uses this configuration. Missing/invalid settings must not
// take down old product reads or silently select the Temporal worker's credentials.
export function readEmployeeLeadReadConfig(env: NodeJS.ProcessEnv = process.env): EmployeeLeadReadConfig | null {
  const {
    EMPLOYEE_LEAD_AUTHORITY_ENDPOINT: endpoint,
    EMPLOYEE_LEAD_AUTHORITY_SERVER_NAME: serverName,
    EMPLOYEE_LEAD_AUTHORITY_CLIENT_CN: clientCn,
    EMPLOYEE_LEAD_AUTHORITY_CA_FILE: caFile,
    EMPLOYEE_LEAD_AUTHORITY_CERT_FILE: certFile,
    EMPLOYEE_LEAD_AUTHORITY_KEY_FILE: keyFile,
  } = env;
  if (!endpoint || !serverName || !clientCn || !validFile(caFile) || !validFile(certFile) || !validFile(keyFile) ||
      new Set([caFile, certFile, keyFile]).size !== 3 ||
      [certFile, keyFile].some(p => p === env.MACHINE_BOOTSTRAP_CERT_FILE || p === env.MACHINE_BOOTSTRAP_KEY_FILE) ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(clientCn) ||
      serverName.length > 253 || isIP(serverName) ||
      !serverName.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))) return null;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || endpoint !== url.origin + EMPLOYEE_LEAD_AUTHORITY_PATH ||
        url.port === '0' || (!isIP(url.hostname.replace(/^\[|\]$/g, '')) && url.hostname !== serverName)) return null;
    return Object.freeze({ endpoint, serverName, clientCn, caFile, certFile, keyFile });
  } catch {
    return null;
  }
}
