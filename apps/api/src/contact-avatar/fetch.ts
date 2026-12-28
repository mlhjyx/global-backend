import { currentDiscoveryV3OperationScope } from "../durable-results/discovery-v3-operation-scope";
import type { ExecutionBroker, ToolContext } from "../tools/tool-contract";
import type { HttpGetInput, HttpGetOutput } from "../tools/source-tools";
import { httpsUrl, photoGrant, websiteImageGrant } from "./policy";

export interface AvatarFetchContext {
  broker: ExecutionBroker;
  workspaceId: string;
  companyId: string;
  source: "website" | "exa";
  /** Trusted page from the checked candidate, required for website images. */
  pageUrl?: string;
  authorizeExternalAction: () => Promise<boolean>;
  signal?: AbortSignal;
}

type PrivateRead = {
  readonly image: boolean;
  readonly delayMs: number;
  accept(bytes: Buffer): void;
};

// The private path is selected by object identity, never by caller-supplied JSON.
// Signed input URLs are non-enumerable. Only a status reaches the tool result;
// the transient bytes are consumed by this one invocation and cannot replay.
const pending = new WeakMap<HttpGetInput, PrivateRead>();
export const avatarReadFor = (input: HttpGetInput) => pending.get(input);

export async function readPublic(
  url: string,
  delayMs: number,
  image: boolean,
  ctx: AvatarFetchContext,
): Promise<Buffer> {
  const parsed = httpsUrl(url);
  if (
    !parsed ||
    parsed.href !== url ||
    !ctx?.broker ||
    !ctx.companyId ||
    !ctx.workspaceId ||
    ctx.workspaceId === "platform" ||
    !ctx.authorizeExternalAction ||
    !Number.isSafeInteger(delayMs) ||
    delayMs < 0 ||
    delayMs > 30_000 ||
    (ctx.source === "exa"
      ? !image ||
        parsed.hostname !== "media.licdn.com" ||
        !parsed.pathname.includes("/profile-displayphoto-")
      : ctx.source !== "website" || (!image && !!parsed.search)) ||
    currentDiscoveryV3OperationScope({ workspaceId: ctx.workspaceId })
  )
    throw Error("AVATAR_DENIED");

  const timeout = AbortSignal.timeout(45_000);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  const page =
    ctx.source === "website" && image ? httpsUrl(ctx.pageUrl ?? "") : null;
  const sourceGrant = () =>
    ctx.source === "website" && image
      ? page && websiteImageGrant(ctx.workspaceId, page, parsed)
      : photoGrant(ctx.workspaceId, ctx.source, parsed.origin);
  const authorizeExternalAction = async () =>
    !signal.aborted &&
    !!sourceGrant() &&
    (await ctx.authorizeExternalAction()) === true &&
    !!sourceGrant();
  const context: ToolContext = {
    workspaceId: ctx.workspaceId,
    taskContractId: "contact.find_decision_makers",
    artifactSubject: { subjectType: "company", subjectId: ctx.companyId },
    purpose: ["enrichment"],
    authorizeExternalAction,
    signal,
  };
  if (!(await authorizeExternalAction())) throw Error("AVATAR_DENIED");
  // Discovery uses the HTML already in hand. A standalone refresh requires
  // the full DOM: the workspace Markdown cache cannot establish card ownership.
  const input = Object.freeze(
    Object.defineProperty<HttpGetInput>(
      { url, respectRobots: true, method: "GET", timeoutMs: 12_000 },
      "url",
      { enumerable: false },
    ),
  );
  let body: Buffer | undefined;
  pending.set(input, {
    image,
    delayMs: Math.max(1000, delayMs),
    accept(bytes) {
      body = bytes;
    },
  });
  try {
    const result = await ctx.broker.invoke<HttpGetInput, HttpGetOutput>(
      "http.get",
      input,
      context,
    );
    if (
      !body?.length ||
      result.data.status !== 200 ||
      !result.data.ok ||
      result.data.blocked ||
      !(await authorizeExternalAction())
    )
      throw Error("AVATAR_FETCH");
    return body;
  } finally {
    pending.delete(input);
  }
}
