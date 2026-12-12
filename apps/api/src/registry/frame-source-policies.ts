import { findRegistryBulkManifest } from '../channels/catalogs/registry-bulk-manifests';
import { deriveSourcePolicyDrafts } from '../channels/channel-source-policy';
import { REGISTRY_FRAME_CONTRACTS } from './raw-contract';

/** Only the local corporate projection can use these reserved keys. Never register
 * a government host or grant network access based on a bulk dataset licence. */
export function registryFrameSourcePolicyInputs() {
  return REGISTRY_FRAME_CONTRACTS.flatMap(contract => {
    const entry = findRegistryBulkManifest(contract.frameKey);
    if (!entry) return [];
    const { manifest } = entry;
    const bulk = manifest.bulkDump;
    if (manifest.driver !== 'bulk_dump_stream' || bulk?.sourceKind !== 'public_registry' ||
        bulk.frameKey !== contract.frameKey || bulk.scheme !== contract.scheme ||
        bulk.defaultCountry !== contract.country || bulk.naceVersion !== contract.naceVersion ||
        manifest.meta.docsUrl !== contract.sourceUrl || manifest.governance?.license !== contract.license ||
        manifest.governance.personalData !== false || !manifest.governance.allowedPurpose?.includes('discovery')) {
      return [];
    }
    const drafts = deriveSourcePolicyDrafts(
      { id: entry.id, mode: 'bulk_dump_stream', category: manifest.meta.category }, manifest,
    );
    const draft = drafts[0];
    if (drafts.length !== 1 || !draft || draft.domain !== new URL(contract.sourceUrl).hostname) return [];
    return [{
      ...draft,
      domain: contract.policyDomain,
      sourceType: 'gov_registry',
      accessMode: 'local_query',
      allowedPurpose: ['discovery'],
      notes: `本地工商数据集 ${contract.frameKey}，仅用于企业发现，禁止用于出网。来源 ${contract.sourceUrl}，许可 ${contract.license}。`,
    }];
  });
}
