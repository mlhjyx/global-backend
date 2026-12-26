import { readEmployeeAuthorityConfig } from './employee-lead-read.config';

export const EMPLOYEE_RESOURCE_AUTHORITY_PATH = '/api/internal/v1/employee-resource-authority';

export function readEmployeeResourceConfig(env: NodeJS.ProcessEnv = process.env) {
  const config = readEmployeeAuthorityConfig(env, 'EMPLOYEE_RESOURCE_AUTHORITY', EMPLOYEE_RESOURCE_AUTHORITY_PATH);
  if (!config || config.clientCn === env.EMPLOYEE_LEAD_AUTHORITY_CLIENT_CN ||
      [config.certFile, config.keyFile].some(file =>
        file === env.EMPLOYEE_LEAD_AUTHORITY_CERT_FILE || file === env.EMPLOYEE_LEAD_AUTHORITY_KEY_FILE)) return null;
  return config;
}
