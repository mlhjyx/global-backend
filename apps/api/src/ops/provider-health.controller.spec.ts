import 'reflect-metadata';
import { BadRequestException, ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { describe, expect, it, vi } from 'vitest';
import { AuthGuard } from '../auth/auth.guard';
import { REQUIRED_SCOPES_METADATA } from '../auth/require-scopes.decorator';
import type { AuthorizationScope } from '../auth/scopes';
import { ScopesGuard } from '../auth/scopes.guard';
import { ProviderHealthController } from './provider-health.controller';
import {
  ProviderHealthInputError,
  type ProviderHealthSweepService,
} from './provider-health-sweep.service';
import type { ProviderHealthSnapshot } from './provider-health.types';

const SAMPLE_SNAPSHOT: ProviderHealthSnapshot = {
  checkedAt: '2026-11-29T12:00:00.000Z',
  fromCache: true,
  cacheTtlSeconds: 3600,
  telemetryScope: 'platform_circuit_only',
  workspaceId: null,
  fxRateCnyPerUsd: 7.3,
  summary: {
    overallSeverity: 'green',
    totalProviders: 1,
    enabledProviders: 1,
    greenCount: 1,
    warnCount: 0,
    redCount: 0,
    sanctionsTotal: 0,
    sanctionsGreenCount: 0,
    sanctionsWarnCount: 0,
    sanctionsRedCount: 0,
    totalHttp402Last24h: 0,
    totalHttp429Last24h: 0,
    totalHttp5xxLast24h: 0,
    totalCircuitOpenLast24h: 0,
    zhHeadline: '全部已启用外部供应商与制裁名单源状态健康。',
  },
  providers: [],
  sanctions: [],
};

function mockExecContext(
  handler: (...args: never[]) => unknown,
  scopes?: readonly AuthorizationScope[],
): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => ProviderHealthController,
    switchToHttp: () => ({
      getRequest: () =>
        scopes
          ? {
              requestContext: {
                workspaceId: '00000000-0000-4000-8000-000000000000',
                userId: 'op-1',
                roles: ['saas-ops'],
                scopes,
              },
            }
          : {},
    }),
  } as unknown as ExecutionContext;
}

describe('ProviderHealthController', () => {
  it('enforces AuthGuard -> ScopesGuard with ops:read on GET and ops:write on POST refresh (blocks non-ops with 403)', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, ProviderHealthController) as unknown[];
    expect(guards).toEqual([AuthGuard, ScopesGuard]);

    const getScopes = Reflect.getMetadata(
      REQUIRED_SCOPES_METADATA,
      ProviderHealthController.prototype.getHealth,
    );
    const refreshScopes = Reflect.getMetadata(
      REQUIRED_SCOPES_METADATA,
      ProviderHealthController.prototype.refreshHealth,
    );
    expect(getScopes).toEqual(['ops:read']);
    expect(refreshScopes).toEqual(['ops:write']);

    const scopesGuard = new ScopesGuard(new Reflector());

    // Unauthenticated / missing requestContext -> 403 fail-closed
    expect(() =>
      scopesGuard.canActivate(mockExecContext(ProviderHealthController.prototype.getHealth)),
    ).toThrow(ForbiddenException);

    // Regular tenant scopes -> 403 on both GET and POST refresh
    expect(() =>
      scopesGuard.canActivate(
        mockExecContext(ProviderHealthController.prototype.getHealth, [
          'acquisition:read',
          'acquisition:write',
        ]),
      ),
    ).toThrow(ForbiddenException);
    expect(() =>
      scopesGuard.canActivate(
        mockExecContext(ProviderHealthController.prototype.refreshHealth, ['ops:read']),
      ),
    ).toThrow(ForbiddenException);

    // Ops scopes -> allowed
    expect(
      scopesGuard.canActivate(
        mockExecContext(ProviderHealthController.prototype.getHealth, ['ops:read']),
      ),
    ).toBe(true);
    expect(
      scopesGuard.canActivate(
        mockExecContext(ProviderHealthController.prototype.refreshHealth, ['ops:write']),
      ),
    ).toBe(true);
  });

  it('wraps GET and POST refresh snapshots in standard { data } envelope and maps input errors to 400', async () => {
    const sweep = {
      getSnapshot: vi.fn().mockResolvedValue(SAMPLE_SNAPSHOT),
      refreshSnapshot: vi.fn().mockResolvedValue({ ...SAMPLE_SNAPSHOT, fromCache: false }),
    } as unknown as ProviderHealthSweepService;
    const controller = new ProviderHealthController(sweep);

    const got = await controller.getHealth('00000000-0000-4000-8000-000000000042');
    expect(got).toEqual({ data: SAMPLE_SNAPSHOT });
    expect(sweep.getSnapshot).toHaveBeenCalledWith({
      workspaceId: '00000000-0000-4000-8000-000000000042',
    });

    const refreshed = await controller.refreshHealth(undefined, {
      workspaceId: '00000000-0000-4000-8000-000000000042',
    });
    expect(refreshed).toEqual({ data: { ...SAMPLE_SNAPSHOT, fromCache: false } });
    expect(sweep.refreshSnapshot).toHaveBeenCalledWith({
      workspaceId: '00000000-0000-4000-8000-000000000042',
    });

    (sweep.getSnapshot as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new ProviderHealthInputError('workspaceId 必须是合法 UUID'),
    );
    await expect(controller.getHealth('bad-uuid')).rejects.toBeInstanceOf(BadRequestException);
  });
});
