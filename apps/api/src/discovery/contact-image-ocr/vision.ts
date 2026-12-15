import { resolveCrossChannelFallbackModels } from '../../model-gateway/model-fallback';
import { createHash } from 'node:crypto';
import { getTask } from '../../ai-tasks/task-registry';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { ProviderHttpError, isRecoverableModelFailure } from '../../model-gateway/providers/provider-output-error';
import type { ModelGateway } from '../../model-gateway/model-gateway';
import type { AiContext } from '../../model-gateway/types';
import type { ContactImageOcrRunner } from './pipeline';

const CONTACT_IMAGE_PROMPT = '读取这一张官网联系方式小图。emails 和 phones 分开列出，每项只能包含一个完整地址或一个号码。';

export function contactImageReader(gateway: Pick<ModelGateway, 'reviewVision'>, ctx: AiContext): ContactImageOcrRunner {
  return async ({ pngBytes, signal }) => {
    const task = getTask('contact.read_image')!;
    const sha256 = createHash('sha256').update(pngBytes).digest('hex');
    const deadline = AbortSignal.timeout(task.timeoutMs!);
    const overall = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const models = [task.model, ...resolveCrossChannelFallbackModels(
      task.model, task.id, process.env, { requireVision: true },
    )];
    for (const model of models) {
      overall.throwIfAborted();
      const attempt = model === task.model && models.length > 1
        ? AbortSignal.any([overall, AbortSignal.timeout(task.primaryAttemptTimeoutMs!)])
        : overall;
      try {
        const result = await gateway.reviewVision<{ emails: string[]; phones: string[] }>({
          task: task.id, model, system: task.description, prompt: CONTACT_IMAGE_PROMPT,
          schema: task.outputSchema, maxTokens: task.maxOutputTokens, maxCostCents: task.maxCostCents!,
          signal: attempt,
          images: [{
            materialClass: 'website_contact_crop', workspaceId: ctx.workspaceId,
            artifactId: 'contact-' + sha256.slice(0, 24), sha256,
            mimeType: 'image/png', bytes: Uint8Array.from(pngBytes),
            target: { locale: 'und', pageId: 'contact', breakpoint: 375 },
          }],
        }, { ...ctx, durableResultSchema: 'contact-read-image/v1', skipGatewayRateLimitBackoff: true });
        return result.data;
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (deadline.aborted && error === deadline.reason) return null;
        // Only a known provider failure can switch channel. Keep budget, identity and policy failures terminal.
        if (error instanceof ProviderHttpError && (error.status === 429 || error.status >= 500)) continue;
        if (isExecutionControlError(error)) throw error;
        if (!attempt.aborted && !isRecoverableModelFailure(error)) throw error;
      }
    }
    return null;
  };
}
