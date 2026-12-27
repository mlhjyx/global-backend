import { COMMUNICATION_ROLE, COMMUNICATION_SCOPE } from './communication-identity';
import type { RuntimeMode } from '../runtime/runtime-environment';
import { OUTREACH_OUTCOME_ROLE, OUTREACH_OUTCOME_SCOPE } from './outreach-outcome-identity';
import { DISCOVERY_ADMISSION_READ_SCOPE, DISCOVERY_RECONCILER_ROLE } from './discovery-reconciler-identity';
import { EMPLOYEE_LEAD_ROLE, EMPLOYEE_LEAD_SCOPE } from './employee-lead-read';
import { EMPLOYEE_RESOURCE_ROLE, EMPLOYEE_RESOURCE_SCOPE } from './employee-resource-read';
import { DISCOVERY_PROTECTION_ROLE, DISCOVERY_PROTECTION_SCOPE } from './discovery-protection';

export const DNC_READER_ROLE = 'saas-outreach-reader';
export const DNC_READ_SCOPE = 'outreach:dnc:read';

export const GENERAL_AUTHORIZATION_SCOPES = Object.freeze([
  'acquisition:read',
  'acquisition:write',
  'acquisition:review',
  'profile:write:formal',
  'claims:review:formal',
  'acquisition:event:ack',
  'acquisition:label:write',
  'acquisition:identity:review',
  // BI-22: data leaving the platform as a file (weekly report CSV). Reading leads does not imply it.
  'acquisition:export',
  'personal-data:read',
  // M4: named-contact surfaces (canonical contacts/contact points and their evidence) for
  // workspace admins. Deliberately narrower than personal-data:read: granting it must not open
  // the event stream or lead detail.
  'contact-discovery:read',
  'compliance:manage',
  DNC_READ_SCOPE,
  'ops:read',
  // 平台渠道治理（数据源归属 P3）：平台级渠道注册/治理/启停/试跑只属于运营身份（saas-ops），
  // 租户的 acquisition:write 不再隐含平台写权限。详见 implementation-records P3。
  'ops:write',
] as const);

export const AUTHORIZATION_SCOPES = Object.freeze([
  ...GENERAL_AUTHORIZATION_SCOPES,
  'document-limits:read',
  'document-limits:apply',
  COMMUNICATION_SCOPE,
  OUTREACH_OUTCOME_SCOPE,
  DISCOVERY_ADMISSION_READ_SCOPE,
  EMPLOYEE_LEAD_SCOPE,
  EMPLOYEE_RESOURCE_SCOPE,
  DISCOVERY_PROTECTION_SCOPE,
] as const);

export type AuthorizationScope = (typeof AUTHORIZATION_SCOPES)[number];
export const ROLES_TO_SCOPES_POLICY = Symbol('ROLES_TO_SCOPES_POLICY');

const KNOWN_SCOPES = new Set<string>(AUTHORIZATION_SCOPES);
const ROLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const RESERVED_ROLE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_POLICY_BYTES = 65_536;
const MAX_TOKEN_ROLES = 128;

type RoleScopeMap = Readonly<Record<string, readonly AuthorizationScope[]>>;

export interface RolesToScopesPolicy {
  resolve(roles: readonly string[]): readonly AuthorizationScope[];
}

export function normalizeTokenRoles(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error('roles claim must be an array');
  if (value.length > MAX_TOKEN_ROLES) {
    throw new Error(`roles claim must not contain more than ${MAX_TOKEN_ROLES} roles`);
  }
  const roles = new Set<string>();
  for (const role of value) {
    if (
      typeof role !== 'string' ||
      RESERVED_ROLE_KEYS.has(role) ||
      !ROLE_PATTERN.test(role)
    ) {
      throw new Error('roles claim contains an invalid role');
    }
    roles.add(role);
  }
  return [...roles];
}

function parseConfiguredMap(raw: string): RoleScopeMap {
  let candidate: unknown;
  try {
    candidate = JSON.parse(raw);
  } catch {
    throw new Error('AUTH_ROLE_SCOPE_MAP_JSON must be valid JSON');
  }
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    Array.isArray(candidate) ||
    Object.getPrototypeOf(candidate) !== Object.prototype
  ) {
    throw new Error('AUTH_ROLE_SCOPE_MAP_JSON must be a JSON object');
  }

  const entries = Object.entries(candidate as Record<string, unknown>);
  if (entries.length === 0) {
    throw new Error('AUTH_ROLE_SCOPE_MAP_JSON must define at least one role');
  }

  const parsed: Record<string, readonly AuthorizationScope[]> = Object.create(null);
  for (const [role, value] of entries) {
    if (RESERVED_ROLE_KEYS.has(role) || !ROLE_PATTERN.test(role)) {
      throw new Error(`AUTH_ROLE_SCOPE_MAP_JSON contains invalid role: ${role}`);
    }
    if (!Array.isArray(value)) {
      throw new Error(`AUTH_ROLE_SCOPE_MAP_JSON scope list must be an array for role: ${role}`);
    }
    if (role === DISCOVERY_PROTECTION_ROLE && (value.length !== 1 || value[0] !== DISCOVERY_PROTECTION_SCOPE)) {
      throw new Error('discovery protector must have only its dedicated scope');
    }
    if (role === EMPLOYEE_RESOURCE_ROLE && (value.length !== 1 || value[0] !== EMPLOYEE_RESOURCE_SCOPE)) {
      throw new Error('resource reader must have only its dedicated scope');
    }
    if (role === EMPLOYEE_LEAD_ROLE && (value.length !== 1 || value[0] !== EMPLOYEE_LEAD_SCOPE)) {
      throw new Error('customer reader must have only its dedicated scope');
    }

    const unique = new Set<AuthorizationScope>();
    for (const scope of value) {
      if (typeof scope !== 'string' || scope.startsWith('document-limits:') || !KNOWN_SCOPES.has(scope)) {
        throw new Error(
          `AUTH_ROLE_SCOPE_MAP_JSON contains unknown authorization scope for role: ${role}`,
        );
      }
      if ((role === DNC_READER_ROLE && scope !== DNC_READ_SCOPE) ||
          (scope === DNC_READ_SCOPE && ![DNC_READER_ROLE, 'saas-admin', 'saas-member'].includes(role))) {
        throw new Error('invalid outreach DNC reader role mapping');
      }
      if ((scope === COMMUNICATION_SCOPE) !== (role === COMMUNICATION_ROLE)) {
        throw new Error('invalid dedicated communication scope mapping');
      }
      if ((scope === OUTREACH_OUTCOME_SCOPE) !== (role === OUTREACH_OUTCOME_ROLE)) {
        throw new Error('outreach:outcome:write and saas-outcome-writer are exclusive to each other');
      }
      if ((scope === DISCOVERY_ADMISSION_READ_SCOPE) !== (role === DISCOVERY_RECONCILER_ROLE)) {
        throw new Error('acquisition:admission:read and saas-discovery-reconciler are exclusive to each other');
      }
      if (scope === DISCOVERY_PROTECTION_SCOPE && role !== DISCOVERY_PROTECTION_ROLE) {
        throw new Error('discovery protection requires the dedicated protector');
      }
      if (scope === EMPLOYEE_LEAD_SCOPE && role !== EMPLOYEE_LEAD_ROLE) {
        throw new Error('customer read scope requires the dedicated customer reader');
      }
      if (scope === EMPLOYEE_RESOURCE_SCOPE && role !== EMPLOYEE_RESOURCE_ROLE) {
        throw new Error('resource read scope requires the dedicated resource reader');
      }
      if (
        (scope === 'profile:write:formal' || scope === 'claims:review:formal') &&
        role !== 'saas-admin'
      ) {
        throw new Error(`AUTH_ROLE_SCOPE_MAP_JSON cannot grant ${scope} to role: ${role}`);
      }
      unique.add(scope as AuthorizationScope);
    }
    parsed[role] = Object.freeze(
      AUTHORIZATION_SCOPES.filter((scope) => unique.has(scope)),
    );
  }
  return Object.freeze(parsed);
}

function policy(roleScopeMap: RoleScopeMap): RolesToScopesPolicy {
  return Object.freeze({
    resolve(roles: readonly string[]): readonly AuthorizationScope[] {
      const granted = new Set<AuthorizationScope>();
      for (const role of roles) {
        const scopes = Object.hasOwn(roleScopeMap, role)
          ? roleScopeMap[role]
          : undefined;
        if (!scopes) continue;
        for (const scope of scopes) granted.add(scope);
      }
      if (granted.has('compliance:manage')) granted.add(DNC_READ_SCOPE);
      return Object.freeze(
        AUTHORIZATION_SCOPES.filter((scope) => granted.has(scope)),
      );
    },
  });
}

export function createRolesToScopesPolicy(
  env: NodeJS.ProcessEnv,
  mode: RuntimeMode,
): RolesToScopesPolicy {
  const raw = env.AUTH_ROLE_SCOPE_MAP_JSON;
  if (raw && Buffer.byteLength(raw, 'utf8') > MAX_POLICY_BYTES) {
    throw new Error(
      `AUTH_ROLE_SCOPE_MAP_JSON must not exceed ${MAX_POLICY_BYTES} UTF-8 bytes`,
    );
  }
  const configured = raw?.trim();
  if (!configured) {
    throw new Error(`AUTH_ROLE_SCOPE_MAP_JSON is required in ${mode}`);
  }
  return policy(parseConfiguredMap(configured));
}
