import type { ChannelManifestDocument } from '@global/contracts';
import {
  ManifestChannelConnector,
  type ConnectorDependencies,
  type ConnectorRunOptions,
  type ConnectorRunResult,
} from '../connector/channel-connector';
import { parseChannelManifest, resolveManifestDriver } from '../connector/channel-manifest';
import {
  sanitizeToRawEntityEnvelope,
  type RawEntityEnvelope,
} from './raw-entity-envelope';

export interface RestJsonApiDriverResult {
  readonly run: ConnectorRunResult;
  readonly envelopes: readonly RawEntityEnvelope[];
  readonly skippedCount: number;
  readonly piiStrippedCount: number;
}

/**
 * 声明式 `rest_json_api` 驱动：复用受治理的 `ManifestChannelConnector`
 * （限速/分页/重试/熔断/认证注入），并将产出严格清洗为零自然人 PII 的 `RawEntityEnvelope[]`。
 */
export class RestJsonApiDriver {
  constructor(private readonly deps: ConnectorDependencies) {}

  async execute(
    rawManifest: ChannelManifestDocument,
    options: ConnectorRunOptions & { channelSlug: string; rejectOnPii?: boolean },
  ): Promise<RestJsonApiDriverResult> {
    const manifest = parseChannelManifest(rawManifest);
    if (resolveManifestDriver(manifest) !== 'rest_json_api') {
      throw new Error('CHANNEL_DRIVER_MISMATCH: expected rest_json_api manifest');
    }
    const connector = new ManifestChannelConnector(this.deps);
    const run = await connector.run(manifest, { maxRequests: options.maxRequests });
    const sourceKind =
      manifest.meta.category === 'customs' || manifest.meta.category === 'tender'
        ? 'public_registry'
        : manifest.meta.category === 'trade_fair'
          ? 'public_trade_fair'
          : 'public_directory';

    const envelopes: RawEntityEnvelope[] = [];
    const seen = new Set<string>();
    let skippedCount = 0;
    let piiStrippedCount = 0;

    for (const record of run.records) {
      const f = record.fields;
      const res = sanitizeToRawEntityEnvelope({
        driver: 'rest_json_api',
        channelSlug: options.channelSlug,
        sourceKind,
        sourceUrl: record.sourceUrl ?? manifest.transport.baseUrl,
        legalName: f.name,
        website: f.website,
        country: f.country,
        industry: f.industry,
        products: f.products ? f.products.split(',').map((s) => s.trim()).filter(Boolean) : [],
        keywords: f.keywords ? f.keywords.split(',').map((s) => s.trim()).filter(Boolean) : [],
        emails: f.email ? [f.email] : [],
        phones: f.phone ? [f.phone] : [],
        // 严禁将个人联系人姓名/职务透传进平台零 PII 信封
        ...(f.contactName ? { contactName: f.contactName } : {}),
        rejectOnPii: options.rejectOnPii === true,
      });
      if (!res.accepted) {
        skippedCount += 1;
        continue;
      }
      piiStrippedCount += res.piiStrippedCount;
      if (seen.has(res.envelope.dedupeKey)) {
        skippedCount += 1;
        continue;
      }
      seen.add(res.envelope.dedupeKey);
      envelopes.push(res.envelope);
    }

    return { run, envelopes, skippedCount, piiStrippedCount };
  }
}
