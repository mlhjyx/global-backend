import type { ModelGateway } from '../model-gateway/model-gateway';
import type { ExecutionBroker } from '../tools/tool-contract';

/** Preserve the original company checks, including batched subjects and fallback calls. */
export function streamingCallPorts(
  gateway: ModelGateway, broker: ExecutionBroker, allowed: () => Promise<boolean>,
): { gateway: ModelGateway; broker: ExecutionBroker } {
  function guarded<T extends { authorizeExternalAction?: () => Promise<boolean> }>(ctx: T) {
    return {
      ...ctx,
      authorizeExternalAction: async () =>
        (!ctx.authorizeExternalAction || await ctx.authorizeExternalAction() === true) && await allowed(),
    };
  }
  return {
    broker: {
      checkSourcePolicy: (...args) => broker.checkSourcePolicy(...args),
      invoke: (tool, input, ctx) => broker.invoke(tool, input, guarded(ctx)),
    },
    gateway: {
      generateText: (input, ctx) => gateway.generateText(input, guarded(ctx)),
      generateStructured: (input, ctx) => gateway.generateStructured(input, guarded(ctx)),
      generateChatWithTools: (input, ctx) => gateway.generateChatWithTools(input, guarded(ctx)),
      reviewVision: (input, ctx) => gateway.reviewVision(input, guarded(ctx)),
      embed: (input, ctx) => gateway.embed(input, guarded(ctx)),
      settleCachedStructured: gateway.settleCachedStructured?.bind(gateway),
    },
  };
}
