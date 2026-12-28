// TSX_TSCONFIG_PATH=apps/api/tsconfig.json node --import tsx --test apps/api/scripts/test-avatar-fetch.mts
// Real ToolBroker and http.get. Replace transport and robots before loading either tool.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { test } from "node:test";
import type { AvatarFetchContext } from "../src/contact-avatar/fetch";
import type {
  PublicHttpDependencies,
  PublicHttpRequestOptions,
} from "../src/adapters/guarded-http";
import type { ToolContext, Tool } from "../src/tools/tool-contract";
import type { ToolTrace } from "../src/tools/tool-broker";

const req = createRequire(import.meta.url);
const workspaceId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";
const image =
  "https://media.licdn.com/dms/image/v2/fixture/profile-displayphoto-shrink_200_200/0/1?e=1&v=beta&t=synthetic-signature";
const page = "https://example.com/team";
const cdn = "https://media.example.org";
const portrait =
  cdn + "/images/project/production/person.jpg?w=256&q=80&auto=format";
const html =
  '<html><body><article><img src="/staff.jpg">Ada Example</article></body></html>';

test("avatar refresh uses one governed http.get per resource, enforces consent and keeps bytes private", async (t) => {
  const modules = new Map<NodeJS.Module, unknown>();
  const stub = (key: string, override: Record<string, unknown>) => {
    const original = req(key);
    const entry = req.cache[req.resolve(key)]!;
    modules.set(entry, original);
    entry.exports = { ...original, ...override };
  };
  t.after(() => {
    for (const [mod, original] of modules) mod.exports = original;
  });
  for (const [key, value] of Object.entries({
    ROBOTS_DISALLOW_ENFORCED: "false",
    CONTACT_AVATAR_WORKSPACES: workspaceId,
    CONTACT_AVATAR_ENABLED: "true",
    CONTACT_AVATAR_EXA_ENABLED: "true",
    CONTACT_AVATAR_GRANTS: JSON.stringify(
      ["website", "exa"].map((source) => ({
        workspaceId,
        source,
        origin: new URL(source === "website" ? page : image).origin,
        ref: "test",
        display: true,
        store: true,
        until: "2099-01-01T00:00:00Z",
      })),
    ),
  })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }

  let allowed = true,
    explicit = true,
    status = 200,
    redirect = false,
    networkError = false;
  let bodyReads = 0,
    robotChecks = 0,
    waits = 0;
  const traces: ToolTrace[] = [];
  const captured: string[] = [];
  const robots = req(
    "../src/adapters/robots.ts",
  ) as typeof import("../src/adapters/robots");
  t.after(() => robots.clearRobotsCache());
  const prime = (target: string, path: string) =>
    robots.evaluateRobotsAccess(target, {
      bypassCache: true,
      resolve: async (raw) => ({
        url: new URL(raw),
        ip: "192.0.2.1",
        family: 4,
        addresses: [],
      }),
      request: async (raw) => {
        const text = "User-agent: *\nDisallow: " + path + "\n";
        return {
          finalUrl: raw,
          status: 200,
          ok: true,
          text,
          body: Buffer.from(text),
          headers: { "content-type": "text/plain" },
        };
      },
    });
  await prime(page, "/private/");
  let firstPhoto = true;
  stub("../src/adapters/robots.ts", {
    async evaluateRobotsAccess(url: string, deps: import("../src/adapters/robots").RobotsDependencies) {
      robotChecks++;
      assert.equal(deps.avatarImage === true, url === image || url === portrait);
      if (url === image && firstPhoto) {
        firstPhoto = false;
        return robots.evaluateRobotsAccess(url, {
          ...deps,
          resolve: async (raw) => ({ url: new URL(raw), ip: "192.0.2.1", family: 4, addresses: [] }),
          request: async (raw, options) => {
            assert.equal(options?.skipRobots404Body, true);
            return { finalUrl: raw, status: 404, ok: false, text: "", body: Buffer.alloc(0), headers: { "content-type": "text/html" } };
          },
        });
      }
      return {
        allowed,
        reason: allowed ? "allowed" : "disallow",
        robotsBasis: explicit ? "200_allowed" : undefined,
        robotsExplicitlyAllowed: explicit,
        crawlDelayMs: 1500,
      };
    },
  });
  stub("../src/adapters/guarded-http.ts", {
    async requestPublicHttp(
      url: string,
      opts: PublicHttpRequestOptions,
      deps: PublicHttpDependencies,
    ) {
      ++bodyReads;
      assert.ok(await deps.authorizeExternalAction!());
      assert.equal(opts.maxRedirects, 0);
      assert.equal(opts.skipRobots404Body, undefined);
      if (networkError) throw Error(url);
      const isPhoto = url === image || url === portrait;
      const body = Buffer.from(isPhoto ? "private-image-bytes" : html);
      return {
        status,
        ok: status === 200,
        headers: { "content-type": isPhoto ? "image/jpeg" : "text/html" },
        body,
        text: body.toString(),
        finalUrl: redirect ? page + "/redirected" : url,
      };
    },
  });

  const { readPublic } = req(
    "../src/contact-avatar/fetch.ts",
  ) as typeof import("../src/contact-avatar/fetch");
  const { httpGetTool } = req(
    "../src/tools/source-tools.ts",
  ) as typeof import("../src/tools/source-tools");
  const { ToolBroker } = req(
    "../src/tools/tool-broker.ts",
  ) as typeof import("../src/tools/tool-broker");
  const { ToolRegistry } = req(
    "../src/tools/tool-registry.ts",
  ) as typeof import("../src/tools/tool-registry");
  const { RateLimiter } = req(
    "../src/execution-limits/rate-limiter.ts",
  ) as typeof import("../src/execution-limits/rate-limiter");
  const registry = new ToolRegistry();
  registry.register({
    ...httpGetTool,
    async execute(
      input: Parameters<typeof httpGetTool.execute>[0],
      ctx: ToolContext,
    ) {
      captured.push(JSON.stringify(input));
      const result = await httpGetTool.execute(input, ctx);
      captured.push(JSON.stringify(result));
      return result;
    },
  } as Tool);
  const limiter = new RateLimiter();
  limiter.respectDomainDelay = async () => {
    waits++;
  };
  const broker = new ToolBroker({
    registry,
    limiter,
    traceRecorder: (trace) => traces.push(trace),
    sourcePolicyReader: async () => ({
      suspended: false,
      accessMode: "crawl",
      allowedPurpose: ["enrichment"],
    }),
    artifactSubjectAdmission: {
      async admit({ subjectRef, workspaceId: selected }) {
        assert.equal(selected, workspaceId);
        assert.deepEqual(subjectRef, {
          subjectId: companyId,
          subjectType: "company",
        });
        return { status: "BOUND", subjectRef };
      },
    },
  });
  const calls = t.mock.method(broker, "invoke");
  const ctx: AvatarFetchContext = {
    workspaceId,
    companyId,
    broker,
    source: "exa",
    authorizeExternalAction: async () => true,
  };
  const photo = () => readPublic(image, 1000, true, ctx);
  const website = () =>
    readPublic(page, 1000, false, { ...ctx, source: "website" });
  await assert.rejects(
    readPublic(image, 1000, true, {
      ...ctx,
      authorizeExternalAction: async () => false,
    }),
  );
  await assert.rejects(
    readPublic(image, 1000, true, { ...ctx, workspaceId: companyId }),
  );
  await assert.rejects(
    readPublic("https://static.licdn.com/placeholder", 1000, true, ctx),
  );
  process.env.CONTACT_AVATAR_EXA_ENABLED = "false";
  await assert.rejects(photo());
  process.env.CONTACT_AVATAR_EXA_ENABLED = "true";
  await assert.rejects(
    readPublic(image, 1000, true, { ...ctx, signal: AbortSignal.abort() }),
  );
  assert.equal(
    traces.length + robotChecks + bodyReads + calls.mock.callCount(),
    0,
  );
  assert.equal((await website()).toString(), html);
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(waits, 1);
  assert.equal(bodyReads, 1);
  assert.equal((await photo()).toString(), "private-image-bytes");
  assert.equal(calls.mock.callCount(), 2);
  // A missing rules file leaves the separate minimum photo delay in force.
  assert.equal(waits, 3);
  assert.equal(bodyReads, 2);
  await prime(page, "/team");
  await assert.rejects(website());
  assert.equal(bodyReads, 2);
  await prime(page, "/private/");
  await prime(image, "/dms/");
  await assert.rejects(photo());
  await prime(image, "/private/");
  explicit = false;
  await assert.rejects(photo());
  allowed = false;
  await assert.rejects(photo());
  assert.equal(bodyReads, 2);
  explicit = allowed = true;
  redirect = true;
  await assert.rejects(photo());
  redirect = false;
  networkError = true;
  await assert.rejects(photo(), /AVATAR_FETCH/u);
  networkError = false;
  status = 429;
  await assert.rejects(photo());
  assert.equal((await limiter.crawlRateLimitFence.check(image)).active, true);
  const before = bodyReads;
  await assert.rejects(photo());
  assert.equal(bodyReads, before);
  assert.ok(calls.mock.calls.every((call) => call.arguments[0] === "http.get"));
  assert.equal(calls.mock.callCount(), 10);
  assert.ok(traces.some((t) => t.toolId === "http.get" && t.status === "OK"));
  assert.doesNotMatch(
    JSON.stringify({ traces, captured }),
    /synthetic-signature|private-image-bytes|profile-displayphoto/u,
  );
  status = 200;
  const cdnCtx: AvatarFetchContext = {
    ...ctx,
    source: "website",
    pageUrl: page,
  };
  const cdnPhoto = () => readPublic(portrait, 1000, true, cdnCtx);
  const originalGrants = JSON.parse(process.env.CONTACT_AVATAR_GRANTS!);
  const cdnGrant = {
    ...originalGrants[0],
    origin: cdn,
    ref: "static-project-permission",
    pageOrigin: new URL(page).origin,
    pathPrefix: "/images/project/production/",
  };
  const setGrants = (...grants: unknown[]) => {
    process.env.CONTACT_AVATAR_GRANTS = JSON.stringify(grants);
  };
  const beforeCdn = calls.mock.callCount();
  await assert.rejects(cdnPhoto(), /AVATAR_DENIED/u);
  setGrants(cdnGrant);
  await assert.rejects(cdnPhoto(), /AVATAR_DENIED/u);
  setGrants(...originalGrants, { ...cdnGrant, workspaceId: companyId });
  await assert.rejects(cdnPhoto(), /AVATAR_DENIED/u);
  setGrants(...originalGrants, {
    ...cdnGrant,
    pageOrigin: "https://other.example.org",
  });
  await assert.rejects(cdnPhoto(), /AVATAR_DENIED/u);
  setGrants(...originalGrants, { ...cdnGrant, until: "2001-01-01T00:00:00Z" });
  await assert.rejects(cdnPhoto(), /AVATAR_DENIED/u);
  setGrants(...originalGrants, cdnGrant);
  await assert.rejects(
    readPublic(
      portrait.replace("/production/", "/production-other/"),
      1000,
      true,
      cdnCtx,
    ),
    /AVATAR_DENIED/u,
  );
  await assert.rejects(
    readPublic(portrait + "&url=https://other.example.org", 1000, true, cdnCtx),
    /AVATAR_DENIED/u,
  );
  await assert.rejects(
    readPublic(portrait + "&w=100", 1000, true, cdnCtx),
    /AVATAR_DENIED/u,
  );
  await assert.rejects(
    readPublic(
      portrait.replace("/person.jpg", "/%2fperson.jpg"),
      1000,
      true,
      cdnCtx,
    ),
    /AVATAR_DENIED/u,
  );
  await assert.rejects(
    readPublic(portrait, 1000, true, { ...cdnCtx, pageUrl: undefined }),
    /AVATAR_DENIED/u,
  );
  assert.equal(calls.mock.callCount(), beforeCdn);
  await prime(portrait, "/images/");
  const beforeCdnTransport = bodyReads;
  await assert.rejects(cdnPhoto());
  assert.equal(bodyReads, beforeCdnTransport);
  await prime(portrait, "/private/");
  assert.equal((await cdnPhoto()).toString(), "private-image-bytes");
  status = 404;
  await assert.rejects(cdnPhoto());
  status = 200;
  redirect = true;
  await assert.rejects(cdnPhoto());
  redirect = false;
  await assert.rejects(
    readPublic(portrait, 1000, true, {
      ...cdnCtx,
      authorizeExternalAction: async () => {
        setGrants(...originalGrants);
        return true;
      },
    }),
    /AVATAR_DENIED/u,
  );
  assert.doesNotMatch(
    JSON.stringify({ traces, captured }),
    /images\/project\/production\/person\.jpg/u,
  );
  // A lookalike public input cannot select a private callback or change normal page results.
  const ordinary = await httpGetTool.execute(
    { url: page, respectRobots: true },
    {
      workspaceId,
      authorizeExternalAction: async () => true,
    },
  );
  assert.equal(ordinary.data.text, html);
  assert.equal(ordinary.provenance?.sourceUrl, page);
});

test("avatar rules checks distinguish large error pages from restrictions", async (t) => {
  const { evaluateRobotsAccess, cachedExplicitRobotsPermission, clearRobotsCache } =
    req("../src/adapters/robots.ts") as typeof import("../src/adapters/robots");
  const { requestPublicHttp } =
    req("../src/adapters/guarded-http.ts") as typeof import("../src/adapters/guarded-http");
  const errorPage = Buffer.from("<html>" + "x".repeat(110_000) + "</html>");
  let status = 404;
  let declaredLength = false;
  let challenge = false;
  let redirectOnce = false;
  let wireRequests = 0;
  const server = createServer((request, response) => {
    wireRequests++;
    assert.equal(request.method, "GET");
    assert.equal(request.url, "/robots.txt");
    if (redirectOnce) {
      redirectOnce = false;
      response.writeHead(302, { location: "https://media.licdn.com/robots.txt" });
      response.end();
      return;
    }
    const body = status === 200
      ? Buffer.from("#".repeat(110_000) + "\nUser-agent: *\nDisallow: /dms/image/\n")
      : errorPage;
    response.writeHead(status, {
      "content-type": status === 200 ? "text/plain" : "text/html",
      ...(declaredLength ? { "content-length": body.length } : { "transfer-encoding": "chunked" }),
      ...(challenge ? { "cf-mitigated": "challenge" } : {}),
    });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    clearRobotsCache();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const boundAddress = { ip: "127.0.0.1", family: 4 as const, addresses: [{ address: "127.0.0.1", family: 4 as const }] };
  const resolve = async (raw: string) => ({ ...boundAddress, url: new URL(raw) });
  const request: typeof requestPublicHttp = async (raw, options, dependencies) => {
    assert.equal(new URL(raw).pathname, "/robots.txt");
    assert.equal(options?.maxBytes, 100_000);
    const response = await requestPublicHttp(raw, options, {
      ...dependencies,
      resolver: async (url) => ({
        ...boundAddress,
        url: new URL(new URL(url).pathname, `http://127.0.0.1:${address.port}`),
      }),
    });
    if (response.status === 404) assert.equal(response.body.length, 0);
    return { ...response, finalUrl: raw };
  };
  const check = (avatarImage: boolean) =>
    evaluateRobotsAccess(image, { resolve, request, avatarImage });

  for (const length of [false, true]) {
    await t.test(length ? "declared length and separate cache" : "streamed body and separate cache", async () => {
      declaredLength = length;
      clearRobotsCache();
      const previous = wireRequests;
      const ordinary = await check(false);
      assert.equal(ordinary.allowed, false);
      assert.equal(ordinary.egressCode, "response_too_large");
      const avatar = await check(true);
      assert.equal(avatar.allowed, true);
      assert.equal(avatar.robotsBasis, "404_absent");
      assert.equal(wireRequests, previous + 2);
      assert.equal(cachedExplicitRobotsPermission(new URL(image), true), true);
      assert.equal(cachedExplicitRobotsPermission(new URL(image)), false);
      assert.equal((await check(true)).allowed, true);
      assert.equal((await check(false)).allowed, false);
      assert.equal(wireRequests, previous + 2);
      clearRobotsCache(new URL(image).origin);
      assert.equal(cachedExplicitRobotsPermission(new URL(image), true), false);
    });
  }
  await t.test("a redirect cannot opt the next hop into a header-only read", async () => {
    clearRobotsCache();
    redirectOnce = true;
    const previous = wireRequests;
    const decision = await check(true);
    assert.equal(wireRequests, previous + 2);
    assert.equal(decision.egressCode, "response_too_large");
    assert.equal(cachedExplicitRobotsPermission(new URL(image), true), false);
  });
  for (const testCase of [
    { label: "404 with explicit challenge", status: 404, challenge: true },
    { label: "403 response", status: 403, challenge: false },
    { label: "rate limit", status: 429, challenge: false },
    { label: "upstream error", status: 503, challenge: false },
    { label: "oversized 200 response", status: 200, challenge: false },
  ]) {
    await t.test(testCase.label, async () => {
      clearRobotsCache();
      status = testCase.status;
      challenge = testCase.challenge;
      declaredLength = true;
      const decision = await check(true);
      assert.equal(decision.allowed, false);
      if (challenge) assert.equal(decision.reason, "http_denied");
      else assert.equal(decision.egressCode, "response_too_large");
      assert.equal(cachedExplicitRobotsPermission(new URL(image), true), false);
    });
  }
});
