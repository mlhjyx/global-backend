import { isExecutionControlError } from "../execution-limits/execution-control-error";

// Only these pre-dispatch broker decisions are scoped to one target or tool.
// Reader outages, execution fences and new reasons remain control failures.
function isSourceDenial(reason: string): boolean {
  if (reason === "not registered" || reason === "no governable domain (required source_policy)") return true;
  // A known domain breaker stops this source before dispatch, not the other companies.
  if (/^recrawl_domain_circuit_open:(?:http_401|http_403|http_429|captcha|login_wall|waf)$/u.test(reason)) return true;
  const target = /^domain (\S+) is SUSPENDED$/u.exec(reason)?.[1]
    ?? /^(?:purpose not allowed for |source_policy unregistered: |source compliance (?:unregistered|not approved): )(\S+)$/u.exec(reason)?.[1];
  return target !== undefined && !isExecutionControlError({ code: target });
}

export class ToolPolicyDenied extends Error {
  readonly #toolId: string;
  readonly #reason: string;
  readonly type: "ToolPolicyDenied" | "ExecutionControlError";

  constructor(toolId: string, reason: string) {
    super(`tool ${toolId} denied: ${reason}`);
    this.name = "ToolPolicyDenied";
    this.#toolId = toolId;
    this.#reason = reason;
    this.type = new.target === ToolPolicyDenied && isSourceDenial(reason) ? "ToolPolicyDenied" : "ExecutionControlError";
  }

  get toolId(): string {
    return this.#toolId;
  }

  get reason(): string {
    return this.#reason;
  }
}
