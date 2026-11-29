import type { ChannelManifestDocument, SdkPluginProtocol } from '@global/contracts';
import { parseChannelManifest, resolveManifestDriver } from '../connector/channel-manifest';
import {
  sanitizeToRawEntityEnvelope,
  type RawEntityEnvelope,
  type RawEntityEnvelopeInput,
} from './raw-entity-envelope';

export interface SdkPluginRawEntity {
  readonly sourceUrl?: string;
  readonly sourceKind?: RawEntityEnvelopeInput['sourceKind'];
  readonly externalRef?: string;
  readonly legalName?: string | null;
  readonly country?: string | null;
  readonly website?: string | null;
  readonly domain?: string | null;
  readonly operatingStatus?: string | null;
  readonly registryId?: RawEntityEnvelopeInput['registryId'];
  readonly legalForm?: string | null;
  readonly city?: string | null;
  readonly region?: string | null;
  readonly postalCode?: string | null;
  readonly nace?: string | null;
  readonly vatId?: string | null;
  readonly lei?: string | null;
  readonly industry?: string | null;
  readonly products?: readonly string[];
  readonly keywords?: readonly string[];
  readonly emails?: readonly string[];
  readonly phones?: readonly string[];
  readonly linkedinUrl?: string | null;
  readonly attributes?: Readonly<Record<string, unknown>> | null;
}

export interface SdkChannelPlugin {
  readonly pluginKey: string;
  readonly protocol: SdkPluginProtocol;
  readonly supportedOperations: readonly string[];
  executeOperation(request: {
    readonly operation: string;
    readonly params: Readonly<Record<string, unknown>>;
    readonly config: Readonly<Record<string, string | number | boolean>>;
  }): Promise<readonly SdkPluginRawEntity[]>;
}

export interface SdkPluginDriverResult {
  readonly pluginKey: string;
  readonly operation: string;
  readonly envelopes: readonly RawEntityEnvelope[];
  readonly skippedCount: number;
  readonly piiStrippedCount: number;
}

/**
 * 特种协议逃生舱注册表（如 VIES SOAP / GLEIF 专用客户端）：
 * 白名单 fail-closed，未注册插件或未声明操作一律拒绝。
 */
export class SdkPluginRegistry {
  private readonly plugins = new Map<string, SdkChannelPlugin>();

  register(plugin: SdkChannelPlugin): this {
    this.plugins.set(plugin.pluginKey, plugin);
    return this;
  }

  get(pluginKey: string): SdkChannelPlugin | undefined {
    return this.plugins.get(pluginKey);
  }

  listKeys(): string[] {
    return [...this.plugins.keys()].sort();
  }
}

export class SdkPluginDriver {
  constructor(private readonly registry: SdkPluginRegistry) {}

  async execute(
    rawManifest: ChannelManifestDocument,
    request: {
      readonly channelSlug: string;
      readonly operation: string;
      readonly params?: Readonly<Record<string, unknown>>;
      readonly rejectOnPii?: boolean;
    },
  ): Promise<SdkPluginDriverResult> {
    const manifest = parseChannelManifest(rawManifest);
    if (resolveManifestDriver(manifest) !== 'sdk_plugin' || !manifest.sdkPlugin) {
      throw new Error('CHANNEL_DRIVER_MISMATCH: expected sdk_plugin manifest');
    }
    const cfg = manifest.sdkPlugin;
    if (!cfg.operations.includes(request.operation)) {
      throw new Error(`SDK_PLUGIN_OPERATION_NOT_ALLOWED:${cfg.pluginKey}:${request.operation}`);
    }
    const plugin = this.registry.get(cfg.pluginKey);
    if (!plugin) {
      throw new Error(`SDK_PLUGIN_NOT_REGISTERED:${cfg.pluginKey}`);
    }
    if (plugin.protocol !== cfg.protocol) {
      throw new Error(`SDK_PLUGIN_PROTOCOL_MISMATCH:${cfg.pluginKey}`);
    }
    if (!plugin.supportedOperations.includes(request.operation)) {
      throw new Error(`SDK_PLUGIN_OPERATION_UNSUPPORTED:${cfg.pluginKey}:${request.operation}`);
    }

    const rawItems = await plugin.executeOperation({
      operation: request.operation,
      params: request.params ?? {},
      config: cfg.config ?? {},
    });

    const envelopes: RawEntityEnvelope[] = [];
    const seen = new Set<string>();
    let skippedCount = 0;
    let piiStrippedCount = 0;

    for (const item of rawItems) {
      const res = sanitizeToRawEntityEnvelope({
        ...item,
        sourceUrl: item.sourceUrl ?? manifest.transport.baseUrl,
        driver: 'sdk_plugin',
        channelSlug: request.channelSlug,
        rejectOnPii: request.rejectOnPii === true,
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

    return {
      pluginKey: cfg.pluginKey,
      operation: request.operation,
      envelopes,
      skippedCount,
      piiStrippedCount,
    };
  }
}
