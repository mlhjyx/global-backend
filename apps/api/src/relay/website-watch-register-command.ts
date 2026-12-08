import type { Logger } from '@nestjs/common';
import type { Prisma, PrismaClient } from '@prisma/client';
import { canonicalDomain } from '../discovery/canonical-domain';
import { loadSuspendedSourceDomains } from '../discovery/source-policy-domain';
import { WEBSITE_WATCH_REGISTRATION_ENABLED } from '../intent/website-watch.service';
import { assertExecutionBudgetPlatformWriterPrincipal } from '../prisma/platform-writer.database';
import {
  MAX_WEBSITE_WATCH_BATCH,
  WEBSITE_WATCH_REGISTER_EVENT,
  WEBSITE_WATCH_REGISTER_SCHEMA_VERSION,
  type WebsiteWatchCandidate,
  type WebsiteWatchRunStatePort,
} from '../temporal/website-watch-enqueue';
import { NonRetryableOutboxCommandError } from './discovery-run-command';

export {
  MAX_WEBSITE_WATCH_BATCH,
  WEBSITE_WATCH_REGISTER_EVENT,
  WEBSITE_WATCH_REGISTER_SCHEMA_VERSION,
  type WebsiteWatchCandidate,
};

const WEB_WATCH_PROVIDER_KEY = 'web_watch';
const DEFAULT_WATCH_CADENCE_MS = 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface WebsiteWatchRegisterPayload {
  readonly runId: string;
  readonly icpId: string;
  readonly companies: readonly WebsiteWatchCandidate[];
}

export interface WebsiteWatchRegisterDispatchResult {
  readonly totalWatched: number;
  readonly created: number;
  readonly alreadyActive: number;
  readonly skipped: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function allowedKeysOnly(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(obj).every((k) => allowed.has(k));
}

const TOP_KEYS = new Set(['runId', 'icpId', 'companies']);
const COMPANY_KEYS = new Set(['companyId', 'domain', 'name', 'region']);

/**
 * Strictly validates the zero-PII internal command payload for automatic website watch registration.
 * Rejects malformed or extra-key payloads as non-retryable so bad commands park cleanly.
 */
export function parseWebsiteWatchRegisterCommand(ev: {
  schemaVersion: number;
  aggregateId: string;
  payload: unknown;
}): WebsiteWatchRegisterPayload {
  if (ev.schemaVersion !== WEBSITE_WATCH_REGISTER_SCHEMA_VERSION) {
    throw new NonRetryableOutboxCommandError('WEBSITE_WATCH_REGISTER_SCHEMA_INVALID');
  }
  if (!isRecord(ev.payload) || !allowedKeysOnly(ev.payload, TOP_KEYS)) {
    throw new NonRetryableOutboxCommandError('WEBSITE_WATCH_REGISTER_PAYLOAD_INVALID');
  }
  const { runId, icpId, companies } = ev.payload;
  if (
    typeof runId !== 'string' ||
    !UUID_RE.test(runId) ||
    runId !== ev.aggregateId ||
    typeof icpId !== 'string' ||
    !UUID_RE.test(icpId) ||
    !Array.isArray(companies) ||
    companies.length === 0 ||
    companies.length > MAX_WEBSITE_WATCH_BATCH
  ) {
    throw new NonRetryableOutboxCommandError('WEBSITE_WATCH_REGISTER_PAYLOAD_INVALID');
  }

  const parsed: WebsiteWatchCandidate[] = [];
  const seenDomains = new Set<string>();
  for (const item of companies) {
    if (!isRecord(item) || !allowedKeysOnly(item, COMPANY_KEYS)) {
      throw new NonRetryableOutboxCommandError('WEBSITE_WATCH_REGISTER_COMPANY_INVALID');
    }
    const { companyId, domain: rawDomain, name: rawName, region: rawRegion } = item;
    if (
      typeof companyId !== 'string' ||
      !UUID_RE.test(companyId) ||
      typeof rawDomain !== 'string' ||
      typeof rawName !== 'string'
    ) {
      throw new NonRetryableOutboxCommandError('WEBSITE_WATCH_REGISTER_COMPANY_INVALID');
    }
    const domain = canonicalDomain(rawDomain);
    const name = rawName.replace(/\s+/gu, ' ').trim().slice(0, 180);
    if (!name) {
      throw new NonRetryableOutboxCommandError('WEBSITE_WATCH_REGISTER_COMPANY_INVALID');
    }
    if (rawRegion !== undefined && rawRegion !== null && typeof rawRegion !== 'string') {
      throw new NonRetryableOutboxCommandError('WEBSITE_WATCH_REGISTER_COMPANY_INVALID');
    }
    if (!domain || seenDomains.has(domain)) continue;
    seenDomains.add(domain);
    parsed.push({
      companyId,
      domain,
      name,
      region: typeof rawRegion === 'string' && rawRegion.trim() ? rawRegion.trim().slice(0, 32) : null,
    });
  }
  if (parsed.length === 0) {
    throw new NonRetryableOutboxCommandError('WEBSITE_WATCH_REGISTER_PAYLOAD_EMPTY');
  }
  return { runId, icpId, companies: parsed };
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    Boolean(error) &&
    typeof error === 'object' &&
    (error as { code?: unknown }).code === 'P2002'
  );
}

/**
 * Executes `WebsiteWatchRegisterRequested` inside the API relay process (which holds the
 * scoped `execution_budget_platform_writer` principal allowed to write `public.monitored_source`).
 *
 * Fail-safe, idempotent, zero external HTTP egress, respects `data_provider.web_watch`,
 * DAT-011 `source_policy` `SUSPENDED` blocks, and workspace company suppression gates.
 */
export async function dispatchWebsiteWatchRegisterCommand(
  deps: {
    readonly relayDb: Pick<PrismaClient, 'dataProvider' | 'sourcePolicy'>;
    readonly platformWriter?: PrismaClient | null;
    readonly runState?: WebsiteWatchRunStatePort;
    readonly logger?: Pick<Logger, 'log' | 'warn' | 'error'>;
  },
  ev: {
    readonly workspaceId: string;
    readonly aggregateId: string;
    readonly schemaVersion: number;
    readonly payload: unknown;
  },
): Promise<WebsiteWatchRegisterDispatchResult> {
  const command = parseWebsiteWatchRegisterCommand(ev);

  if (!WEBSITE_WATCH_REGISTRATION_ENABLED) {
    deps.logger?.log(`官网监测已停运，未登记（run ${command.runId}）`);
    return { totalWatched: 0, created: 0, alreadyActive: 0, skipped: command.companies.length };
  }

  if (!deps.platformWriter) {
    deps.logger?.warn(
      `website watch register skipped for run ${command.runId}: platformWriter unavailable`,
    );
    return { totalWatched: 0, created: 0, alreadyActive: 0, skipped: command.companies.length };
  }

  await assertExecutionBudgetPlatformWriterPrincipal(
    deps.platformWriter,
    'OutboxRelayService.websiteWatchRegister',
  );

  const provider = await deps.relayDb.dataProvider.findUnique({
    where: { key: WEB_WATCH_PROVIDER_KEY },
    select: { status: true },
  });
  if (provider && provider.status !== 'ENABLED') {
    deps.logger?.log(
      `website watch register skipped for run ${command.runId}: data_provider.web_watch=${provider.status}`,
    );
    return { totalWatched: 0, created: 0, alreadyActive: 0, skipped: command.companies.length };
  }

  const suspendedDomains = await loadSuspendedSourceDomains(
    deps.relayDb,
    command.companies.map(({ domain }) => domain),
  );

  let created = 0;
  let alreadyActive = 0;
  let skipped = 0;

  for (const company of command.companies) {
    if (suspendedDomains.has(company.domain)) {
      skipped += 1;
      continue;
    }
    if (deps.runState) {
      const allowed = await deps.runState
        .companyAllowed(ev.workspaceId, company.companyId)
        .catch(() => false);
      if (!allowed) {
        skipped += 1;
        continue;
      }
    }

    const sourceKey = `${WEB_WATCH_PROVIDER_KEY}:${company.domain}`;
    const existing = await deps.platformWriter.monitoredSource.findUnique({
      where: { sourceKey },
      select: { id: true },
    });
    if (existing) {
      alreadyActive += 1;
      continue;
    }

    const originView = deps.runState?.readCompanyWebOrigin
      ? await deps.runState
          .readCompanyWebOrigin(ev.workspaceId, company.companyId)
          .catch(() => null)
      : null;
    if (originView?.fresh && !originView.usable) {
      skipped += 1;
      continue;
    }
    const watchEntryUrl =
      originView?.usable && originView.entryUrl
        ? originView.entryUrl
        : `https://${company.domain}/`;

    try {
      await deps.platformWriter.monitoredSource.create({
        data: {
          providerKey: WEB_WATCH_PROVIDER_KEY,
          sourceKey,
          label: `${company.domain} 官网监控`,
          config: {
            company: { name: company.domain, domain: company.domain },
            pages: [{ url: watchEntryUrl, kind: 'generic' }],
          } as unknown as Prisma.InputJsonValue,
          cadence: {
            kind: 'fixed',
            everyMs: DEFAULT_WATCH_CADENCE_MS,
          } as unknown as Prisma.InputJsonValue,
          region: null,
          status: 'ACTIVE',
        },
      });
      created += 1;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        alreadyActive += 1;
      } else {
        skipped += 1;
        deps.logger?.warn(
          `website watch create failed for run ${command.runId} company ${company.companyId}: ${
            error instanceof Error ? error.name : 'unknown'
          }`,
        );
      }
    }
  }

  const totalWatched = created + alreadyActive;
  if (deps.runState && totalWatched > 0) {
    await deps.runState
      .updateRunWatchesCount(ev.workspaceId, command.runId, totalWatched)
      .catch((err) => {
        deps.logger?.warn(
          `website watch run stats update failed for run ${command.runId}: ${
            err instanceof Error ? err.name : 'unknown'
          }`,
        );
      });
  }

  deps.logger?.log(
    `website watches synced for run ${command.runId}: created=${created} existing=${alreadyActive} skipped=${skipped}`,
  );
  return { totalWatched, created, alreadyActive, skipped };
}
