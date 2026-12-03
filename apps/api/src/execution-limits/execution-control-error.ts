const MAX_CAUSE_DEPTH = 12;
const MAX_CONTROL_TOKEN_LENGTH = 256;
const PLAIN_FAILURE_KEYS = Object.freeze([
  'cause',
  'code',
  'message',
  'name',
  'stack',
  'type',
]);
const TEMPORAL_ACTIVITY_FAILURE_KEYS = Object.freeze([
  'activityId',
  'activityType',
  'cause',
  'failure',
  'identity',
  'message',
  'retryState',
  'stack',
]);
const TEMPORAL_APPLICATION_FAILURE_KEYS = Object.freeze([
  'category',
  'cause',
  'details',
  'failure',
  'message',
  'nextRetryDelay',
  'nonRetryable',
  'stack',
  'type',
]);
const LEGACY_TEMPORAL_APPLICATION_FAILURE_COMPATIBILITY = Object.freeze({
  sdkBoundary: '@temporalio/workflow@1.20.x',
  genericTypes: Object.freeze(['', 'Error']),
});

function controlToken(value: unknown): boolean {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_CONTROL_TOKEN_LENGTH
  ) {
    return false;
  }
  const token = value.toUpperCase();
  return (
    token === 'EXECUTIONCONTROLERROR' ||
    token === 'DISCOVERY_EXECUTION_CONTEXT_INVALID' ||
    token === 'DISCOVERY_PROVIDER_COUNT_LIMIT' ||
    token === 'DISCOVERY_FIT_COMPANY_LIMIT' ||
    token === 'DISCOVERY_QUERY_RECEIPT_INTEGRITY_HOLD' ||
    token.includes('EXECUTION_BUDGET_') ||
    token.includes('EXECUTIONBUDGET') ||
    token.includes('BUDGET_') ||
    (token.includes('BUDGET') && token.includes('ERROR')) ||
    token.includes('BUDGETOPERATIONREPLAY') ||
    token.includes('BUDGETSTORE') ||
    token.includes('BUDGETEXCEEDED') ||
    token.includes('PAIDOPERATIONUNKNOWN') ||
    token.includes('DOMAIN_ACK_') ||
    token.includes('DOMAINACK') ||
    token.includes('DURABLE_EXECUTION_RECEIPT_') ||
    token.includes('DURABLEEXECUTIONRECEIPT') ||
    token.includes('GENERIC_OPERATION_ARTIFACT_') ||
    token.includes('GENERICOPERATIONARTIFACT') ||
    token.includes('ARTIFACTSTORAGEERROR') ||
    /PLATFORM_EGRESS_|TENANT_TECHNICAL_COST_CAP_/u.test(token) ||
    (token.startsWith('VENDOR_WEB_SEARCH_') &&
      token !== 'VENDOR_WEB_SEARCH_NOT_EXECUTED') ||
    token.includes('DURABLE_REPLAY_') ||
    token.includes('_REPLAY_')
  );
}

export class ExecutionControlError extends Error {
  readonly code: string;
  readonly type = 'ExecutionControlError';

  constructor(code: string) {
    if (
      !/^[A-Z][A-Z0-9_]{2,127}$/u.test(code) ||
      !controlToken(code)
    ) {
      throw new TypeError('EXECUTION_CONTROL_ERROR_CODE_INVALID');
    }
    super(code);
    this.name = 'ExecutionControlError';
    this.code = code;
  }
}

type SafeFailureSnapshot = Readonly<{
  family: SafeFailureFamily;
  code?: unknown;
  type?: unknown;
  name?: unknown;
  message?: unknown;
  cause?: unknown;
}>;
type SafeFailureFamily = 'PLAIN' | 'TEMPORAL_ACTIVITY' | 'TEMPORAL_APPLICATION';

function exactKeys(
  keys: readonly string[],
  expected: readonly string[],
): boolean {
  return (
    keys.length === expected.length &&
    expected.every((key) => keys.includes(key))
  );
}

function safeFailureFamily(keys: readonly string[]): SafeFailureFamily | null {
  if (exactKeys(keys, TEMPORAL_ACTIVITY_FAILURE_KEYS)) {
    return 'TEMPORAL_ACTIVITY';
  }
  if (exactKeys(keys, TEMPORAL_APPLICATION_FAILURE_KEYS)) {
    return 'TEMPORAL_APPLICATION';
  }
  return keys.every((key) => PLAIN_FAILURE_KEYS.includes(key))
    ? 'PLAIN'
    : null;
}

const NATIVE_DOM_EXCEPTION_PROTOTYPE: object | null = (() => {
  const ctor = (globalThis as { DOMException?: unknown }).DOMException;
  return typeof ctor === 'function' &&
    typeof ctor.prototype === 'object' &&
    ctor.prototype !== null
    ? ctor.prototype
    : null;
})();
const NATIVE_DOM_EXCEPTION_GETTERS = Object.freeze({
  name: NATIVE_DOM_EXCEPTION_PROTOTYPE
    ? Object.getOwnPropertyDescriptor(NATIVE_DOM_EXCEPTION_PROTOTYPE, 'name')?.get
    : undefined,
  message: NATIVE_DOM_EXCEPTION_PROTOTYPE
    ? Object.getOwnPropertyDescriptor(NATIVE_DOM_EXCEPTION_PROTOTYPE, 'message')?.get
    : undefined,
  code: NATIVE_DOM_EXCEPTION_PROTOTYPE
    ? Object.getOwnPropertyDescriptor(NATIVE_DOM_EXCEPTION_PROTOTYPE, 'code')?.get
    : undefined,
});

function isNativeDomExceptionInstance(value: object): boolean {
  if (!NATIVE_DOM_EXCEPTION_PROTOTYPE) return false;
  try {
    return Object.getPrototypeOf(value) === NATIVE_DOM_EXCEPTION_PROTOTYPE;
  } catch {
    return false;
  }
}

function isTrustedNativeDomGetter(
  descriptor: PropertyDescriptor | undefined,
  expected: (() => unknown) | undefined,
): boolean {
  return Boolean(
    descriptor &&
      expected &&
      typeof descriptor.get === 'function' &&
      descriptor.get === expected &&
      descriptor.set === undefined,
  );
}

function safeFailurePrototypeChain(value: object): boolean {
  const visited = new Set<object>();
  let prototype: object | null;
  try {
    prototype = Object.getPrototypeOf(value) as object | null;
  } catch {
    return false;
  }
  for (let depth = 0; prototype && depth <= 8; depth += 1) {
    if (visited.has(prototype)) return false;
    visited.add(prototype);
    try {
      const descriptors = Object.getOwnPropertyDescriptors(prototype);
      const isDirectNativeDomProto =
        depth === 0 &&
        NATIVE_DOM_EXCEPTION_PROTOTYPE !== null &&
        prototype === NATIVE_DOM_EXCEPTION_PROTOTYPE;
      for (const key of ['cause', 'code', 'type'] as const) {
        if (!descriptors[key]) continue;
        if (
          isDirectNativeDomProto &&
          key === 'code' &&
          isTrustedNativeDomGetter(descriptors[key], NATIVE_DOM_EXCEPTION_GETTERS.code)
        ) {
          continue;
        }
        return false;
      }
      for (const key of ['message', 'name', 'stack'] as const) {
        const descriptor = descriptors[key];
        if (!descriptor || 'value' in descriptor) continue;
        if (
          isDirectNativeDomProto &&
          (key === 'message' || key === 'name') &&
          isTrustedNativeDomGetter(descriptor, NATIVE_DOM_EXCEPTION_GETTERS[key])
        ) {
          continue;
        }
        return false;
      }
      prototype = Object.getPrototypeOf(prototype) as object | null;
    } catch {
      return false;
    }
  }
  return prototype === null;
}

function safeFailureSnapshot(value: object): SafeFailureSnapshot | null {
  try {
    if (!safeFailurePrototypeChain(value)) {
      return null;
    }
    const nativeDomException = isNativeDomExceptionInstance(value);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const ownKeys = Reflect.ownKeys(descriptors);
    if (ownKeys.some((key) => typeof key !== 'string')) return null;
    const keys = ownKeys as string[];
    const family = safeFailureFamily(keys);
    if (
      !family ||
      Object.entries(descriptors).some(
        ([key, descriptor]) =>
          !('value' in descriptor) &&
          !(
            // V8 exposes a lazy own `stack` accessor on ordinary Error values
            // (and native DOMException instances, whose `message` lives on the
            // native prototype getter). It is ignored, never invoked or copied.
            key === 'stack' &&
            ((descriptors.message && 'value' in descriptors.message) ||
              nativeDomException)
          ),
      )
    ) {
      return null;
    }
    let resolvedName: unknown = descriptors.name?.value;
    let resolvedMessage: unknown = descriptors.message?.value;
    if (nativeDomException) {
      if (
        !NATIVE_DOM_EXCEPTION_GETTERS.name ||
        !NATIVE_DOM_EXCEPTION_GETTERS.message ||
        !NATIVE_DOM_EXCEPTION_GETTERS.code
      ) {
        return null;
      }
      // Always run V8's internal-slot brand check against forged prototypes.
      NATIVE_DOM_EXCEPTION_GETTERS.code.call(value);
      if (!descriptors.name) {
        resolvedName = NATIVE_DOM_EXCEPTION_GETTERS.name.call(value);
      }
      if (!descriptors.message) {
        resolvedMessage = NATIVE_DOM_EXCEPTION_GETTERS.message.call(value);
      }
      if (
        typeof resolvedName !== 'string' ||
        resolvedName.length > MAX_CONTROL_TOKEN_LENGTH ||
        typeof resolvedMessage !== 'string'
      ) {
        return null;
      }
    }
    const tokenValues =
      family === 'PLAIN'
        ? (['code', 'type', 'name'] as const)
        : family === 'TEMPORAL_APPLICATION'
          ? (['type'] as const)
          : ([] as const);
    for (const key of tokenValues) {
      const descriptor = descriptors[key];
      if (
        descriptor &&
        descriptor.value !== undefined &&
        (typeof descriptor.value !== 'string' ||
          descriptor.value.length > MAX_CONTROL_TOKEN_LENGTH)
      ) {
        return null;
      }
    }
    return Object.freeze({
      family,
      code: descriptors.code?.value,
      type: descriptors.type?.value,
      name: resolvedName,
      message: resolvedMessage,
      cause: descriptors.cause?.value,
    });
  } catch {
    return null;
  }
}

function isLegacyTemporalApplicationControl(
  snapshot: SafeFailureSnapshot,
): boolean {
  if (
    snapshot.family !== 'TEMPORAL_APPLICATION' ||
    typeof snapshot.type !== 'string' ||
    !LEGACY_TEMPORAL_APPLICATION_FAILURE_COMPATIBILITY.genericTypes.includes(
      snapshot.type,
    ) ||
    typeof snapshot.message !== 'string' ||
    !/^[A-Z][A-Z0-9_]{2,127}$/u.test(snapshot.message)
  ) {
    return false;
  }
  return controlToken(snapshot.message);
}

const RECOVERABLE_MODEL_FAILURE_PROTOTYPES = new WeakSet<object>();
// Host error classes (fetch's AbortError/TimeoutError are DOMExceptions) are
// looked up defensively: Temporal's workflow sandbox may not define them.
const HOST_ERROR_CLASSES: readonly unknown[] = [
  (globalThis as { DOMException?: unknown }).DOMException,
  (globalThis as { WebAssembly?: Record<string, unknown> }).WebAssembly?.CompileError,
  (globalThis as { WebAssembly?: Record<string, unknown> }).WebAssembly?.LinkError,
  (globalThis as { WebAssembly?: Record<string, unknown> }).WebAssembly?.RuntimeError,
];
const BUILT_IN_ERROR_PROTOTYPES: ReadonlySet<object> = new Set<object>(
  [EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError, AggregateError, ...HOST_ERROR_CLASSES]
    .filter((errorClass): errorClass is { prototype: object } => typeof errorClass === 'function')
    .map((errorClass) => errorClass.prototype),
);

/**
 * Registers an error class whose own instances report one unusable model
 * answer: bad JSON, a schema miss or a task-gate rejection. Such an answer is
 * not a control-plane decision. The call was reserved and settled before the
 * error left the gateway, so a caller with a deterministic fallback may absorb
 * it. Only instances whose immediate prototype is a registered class qualify:
 * a subclass fails closed until it is registered on its own.
 */
export function registerRecoverableModelFailureClass(
  errorClass: abstract new (...args: never[]) => Error,
): void {
  const prototype: unknown = errorClass.prototype;
  // Built-in errors (fetch's TypeError among them) must keep their shape check.
  if (
    typeof prototype !== 'object' ||
    prototype === null ||
    !(prototype instanceof Error) ||
    BUILT_IN_ERROR_PROTOTYPES.has(prototype)
  ) {
    throw new TypeError('RECOVERABLE_MODEL_FAILURE_CLASS_INVALID');
  }
  RECOVERABLE_MODEL_FAILURE_PROTOTYPES.add(prototype);
}


/**
 * The cause link of a registered recoverable model failure, or null when the
 * value is not one. Own code/type/name fields must still be free of control
 * tokens, and every field is read as a data descriptor, never through an
 * accessor; anything unreadable fails closed.
 */
function recoverableModelFailureLink(value: object): { readonly cause: unknown } | null {
  try {
    if (!RECOVERABLE_MODEL_FAILURE_PROTOTYPES.has(Object.getPrototypeOf(value) as object)) {
      return null;
    }
    for (const key of ['code', 'type', 'name'] as const) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) continue;
      if (!('value' in descriptor)) return null;
      const field: unknown = descriptor.value;
      if (field !== undefined && (typeof field !== 'string' || controlToken(field))) return null;
    }
    const cause = Object.getOwnPropertyDescriptor(value, 'cause');
    if (!cause) return { cause: undefined };
    return 'value' in cause ? { cause: cause.value as unknown } : null;
  } catch {
    return null;
  }
}

/**
 * Temporal preserves application failures under one or more ActivityFailure /
 * ApplicationFailure `cause` wrappers. Control-plane denials must therefore be
 * classified structurally instead of by the outer Error class alone.
 */
export function isExecutionControlError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return true;
  const visited = new Set<object>();
  let current = error;

  for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
    if (!current || typeof current !== 'object') return true;
    if (visited.has(current)) return true;
    visited.add(current);
    const recoverable = recoverableModelFailureLink(current);
    if (recoverable) {
      if (recoverable.cause === null || recoverable.cause === undefined) return false;
      if (typeof recoverable.cause !== 'object') return true;
      current = recoverable.cause;
      continue;
    }
    const snapshot = safeFailureSnapshot(current);
    if (!snapshot) return true;
    if (
      [snapshot.code, snapshot.type, snapshot.name].some(controlToken) ||
      isLegacyTemporalApplicationControl(snapshot)
    ) {
      return true;
    }
    if (snapshot.cause === null || snapshot.cause === undefined) return false;
    if (typeof snapshot.cause !== 'object') return true;
    current = snapshot.cause;
  }
  return true;
}
