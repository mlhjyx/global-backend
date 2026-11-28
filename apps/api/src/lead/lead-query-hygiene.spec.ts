import { describe, expect, it, vi } from 'vitest';
import {
  buildLeadCandidatesWhere,
  buildLeadListWhere,
  isLeadRowVisibleInDefaultView,
  judgedLeadWhereFilter,
  parseIncludeUnjudgedFlag,
} from './lead-query-hygiene';
import { LeadService } from './lead.service';

const CTX = { workspaceId: 'ws-1', userId: 'user-1', roles: ['ADMIN'] } as never;

describe('lead-query-hygiene (F9 — Wave 2 Track B)', () => {
  it('parses includeUnjudged flags strictly (default false)', () => {
    expect(parseIncludeUnjudgedFlag(undefined)).toBe(false);
    expect(parseIncludeUnjudgedFlag('')).toBe(false);
    expect(parseIncludeUnjudgedFlag('false')).toBe(false);
    expect(parseIncludeUnjudgedFlag('0')).toBe(false);
    expect(parseIncludeUnjudgedFlag(false)).toBe(false);
    expect(parseIncludeUnjudgedFlag('true')).toBe(true);
    expect(parseIncludeUnjudgedFlag('TRUE')).toBe(true);
    expect(parseIncludeUnjudgedFlag('1')).toBe(true);
    expect(parseIncludeUnjudgedFlag('yes')).toBe(true);
    expect(parseIncludeUnjudgedFlag(true)).toBe(true);
  });

  it('excludes fitVerdict IS NULL by default and allows explicit includeUnjudged opt-in', () => {
    expect(judgedLeadWhereFilter()).toEqual({ fitVerdict: { not: null } });
    expect(judgedLeadWhereFilter(false)).toEqual({ fitVerdict: { not: null } });
    expect(judgedLeadWhereFilter(true)).toEqual({});

    expect(buildLeadListWhere({ icpId: 'icp-1', queue: 'recommended' })).toEqual({
      icpId: 'icp-1',
      queue: 'recommended',
      fitVerdict: { not: null },
    });
    expect(
      buildLeadListWhere({ icpId: 'icp-1', includeUnjudged: true }),
    ).toEqual({
      icpId: 'icp-1',
    });

    expect(buildLeadCandidatesWhere({ runPrefix: 'qualify:run-1:' })).toEqual({
      scoreDetail: { path: ['candidateBatchRef'], string_starts_with: 'qualify:run-1:' },
      fitVerdict: { not: null },
    });
    expect(
      buildLeadCandidatesWhere({ runPrefix: 'qualify:run-1:', includeUnjudged: true }),
    ).toEqual({
      scoreDetail: { path: ['candidateBatchRef'], string_starts_with: 'qualify:run-1:' },
    });

    expect(isLeadRowVisibleInDefaultView({ fitVerdict: 'match' })).toBe(true);
    expect(isLeadRowVisibleInDefaultView({ fitVerdict: null })).toBe(false);
    expect(isLeadRowVisibleInDefaultView({ fitVerdict: null }, true)).toBe(true);
  });

  it('filters out legacy fitVerdict=null rows in LeadService.list by default and exposes them when includeUnjudged=true', async () => {
    const rows = [
      { id: 'lead-judged', canonicalCompanyId: 'c-1', fitVerdict: 'match', totalScore: 0.85, decisions: [] },
      { id: 'lead-legacy-null', canonicalCompanyId: 'c-2', fitVerdict: null, totalScore: null, decisions: [] },
    ];
    const findMany = vi.fn(async () => rows);
    const tx = {
      lead: { findMany },
      canonicalCompany: { findMany: vi.fn(async () => []) },
      fieldEvidence: { findMany: vi.fn(async () => []) },
    };
    const service = new LeadService(
      { withWorkspace: async <T>(_ws: string, fn: (t: unknown) => Promise<T>) => fn(tx) } as never,
      {} as never,
      {} as never,
    );

    const defaultPage = await service.list(CTX, { limit: 10 });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { fitVerdict: { not: null } } }),
    );
    expect(defaultPage.data.map((r) => r.id)).toEqual(['lead-judged']);

    findMany.mockClear();
    const diagPage = await service.list(CTX, { limit: 10, includeUnjudged: true });
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
    expect(diagPage.data.map((r) => r.id)).toEqual(['lead-judged', 'lead-legacy-null']);
  });
});
