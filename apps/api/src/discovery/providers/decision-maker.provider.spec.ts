import { once } from 'node:events';
import { createServer as createNetServer, type Server as NetServer } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { requestPublicHttp } from '../../adapters/guarded-http';

vi.mock('../../adapters/robots', () => ({ isAllowedByRobots: vi.fn(async () => true) }));

// 抽取层（LLM）只在这组单测里被间接调用（首页兜底用例）；用一个按页面文本回人的桩，
// 避免真模型调用。
vi.mock('../../model-runtime/structured-task-runtime-bridge', () => ({
  executeStructuredTaskWithRuntime: vi.fn(
    async (_gateway: unknown, input: { prompt?: string }) => ({
      data: {
        people: (input?.prompt ?? '').includes('HOMEPAGE-TEAM-BLOCK')
          ? [
              { full_name: 'Home Person', title: 'Geschäftsführer', is_target_role: false },
              // 机构名冒充人名：cleanPersonName 应丢弃（只留上面那一个）。
              { full_name: 'Acme Solutions GmbH' },
            ]
          : (input?.prompt ?? '').includes('PAGE-PEOPLE')
            ? [{ full_name: 'Page Person', title: 'Vertrieb', is_target_role: false }]
            : [],
      },
    }),
  ),
}));

import { isAllowedByRobots } from '../../adapters/robots';
import { executeStructuredTaskWithRuntime } from '../../model-runtime/structured-task-runtime-bridge';
import {
  DecisionMakerProvider,
  extractAnchorsFromHtml,
  sameRegistrableHost,
  scorePeoplePageUrl,
} from './decision-maker.provider';
import type { ExecutionBroker } from '../../tools/tool-contract';

const robotsMock = vi.mocked(isAllowedByRobots);

beforeEach(() => {
  robotsMock.mockReset();
  robotsMock.mockResolvedValue(true);
});

describe('决策人页优先级打分（Impressum 优先）', () => {
  it('Impressum/法律声明最高（德国依法列 Geschäftsführer）', () => {
    expect(scorePeoplePageUrl('https://x.de/impressum')).toBe(100);
    expect(scorePeoplePageUrl('https://x.com/en/imprint')).toBe(100);
    expect(scorePeoplePageUrl('https://x.fr/mentions-legales')).toBe(100);
  });

  it('管理层 > 团队 > 关于 > 联系', () => {
    const mgmt = scorePeoplePageUrl('https://x.de/geschaeftsfuehrung');
    const team = scorePeoplePageUrl('https://x.de/team');
    const about = scorePeoplePageUrl('https://x.de/ueber-uns');
    const contact = scorePeoplePageUrl('https://x.de/kontakt');
    expect(mgmt).toBeGreaterThan(team);
    expect(team).toBeGreaterThan(about);
    expect(about).toBeGreaterThan(contact);
    expect(contact).toBeGreaterThan(0);
  });

  it('英文管理层页也命中', () => {
    expect(scorePeoplePageUrl('https://x.com/company/leadership')).toBeGreaterThanOrEqual(95);
    expect(scorePeoplePageUrl('https://x.com/management-team')).toBeGreaterThanOrEqual(95);
  });

  it('非人物页得 0（不误抓产品/新闻页）', () => {
    expect(scorePeoplePageUrl('https://x.de/produkte/laser')).toBe(0);
    expect(scorePeoplePageUrl('https://x.de/news/2026')).toBe(0);
  });
});

describe('raw-HTML anchor fallback（M5：markdown 丢链接时补抽人物页）', () => {
  it('handles unquoted hrefs and hostile unterminated markup in linear time', () => {
    expect(extractAnchorsFromHtml('<a href=team>Team</a>', 'https://acme.de/')).toEqual([
      'https://acme.de/team',
    ]);
    // 3MB 的未闭合 `<a ` 串：回溯正则会二次方卡死；线性扫描必须是秒级完成。
    const hostile = '<a '.repeat(300_000);
    const started = Date.now();
    expect(extractAnchorsFromHtml(hostile, 'https://acme.de/')).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('only follows a redirected host inside the same registrable domain', () => {
    expect(sameRegistrableHost('www.acme.de', 'acme.de')).toBe(true);
    expect(sameRegistrableHost('shop.acme.de', 'www.acme.de')).toBe(true);
    expect(sameRegistrableHost('parked.example', 'acme.de')).toBe(false);
  });

  it('extracts same-site anchors from raw HTML with relative links and www tolerance', () => {
    const html = `
      <a href="common/info/impressum.html">Impressum</a>
      <a href="https://www.acme.de/team/">Team</a>
      <a href="mailto:x@acme.de">mail</a>
      <a href="javascript:void(0)">js</a>
      <a href="https://other.example/impressum">ext</a>
      <a href="/impressum#top">dup</a>`;
    expect(extractAnchorsFromHtml(html, 'https://acme.de/')).toEqual([
      'https://acme.de/common/info/impressum.html',
      // 尾斜杠是站点给出的形态，必须原样保留（部分站点两种形态返回不同内容）。
      'https://www.acme.de/team/',
      'https://acme.de/impressum',
    ]);
  });

  it('keeps the trailing-slash form and dedupes its slash-less twin', () => {
    // M5：michalowski-gmbh.de 对无尾斜杠形态回 39 字节反爬空壳，crawl4ai 直接 500；
    // 归一化去斜杠会把好链接换成坏链接。
    const html =
      '<a href="https://acme.de/impressum/">Impressum</a>' +
      '<a href="https://acme.de/impressum">dup</a>' +
      '<a href="/team/">Team</a><a href="/team">dup</a>' +
      // 反过来（无斜杠先出现）也要留下可抓的带斜杠形态。
      '<a href="/kontakt">Kontakt</a><a href="/kontakt/">dup</a>';
    expect(extractAnchorsFromHtml(html, 'https://acme.de/')).toEqual([
      'https://acme.de/impressum/',
      'https://acme.de/team/',
      'https://acme.de/kontakt/',
    ]);
  });

  it('uses the redirected host and prefetches people pages when markdown carries none', async () => {
    const calls: Array<{ tool: string; url?: string }> = [];
    const broker = {
      invoke: vi.fn(async (tool: string, input: { url?: string }) => {
        calls.push({ tool, url: input.url });
        if (tool === 'crawl4ai.fetch' && input.url === 'https://acme.de/') {
          return { data: { url: input.url, text: 'H'.repeat(200) } };
        }
        if (tool === 'http.get') {
          return {
            data: {
              status: 200,
              ok: true,
              mediaType: 'text/plain',
              finalUrl: 'https://www.acme.de/',
              // 非标准路径的 Impressum：不在 FIXED_PATHS 里，只有锚点补抽能找到。
              text: '<a href="/team">Team</a><a href="common/info/impressum.html">Impressum</a>',
            },
          };
        }
        return { data: { url: input.url, text: '' } };
      }),
    } as unknown as ExecutionBroker;
    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });

    await provider.findDecisionMakers(
      { domain: 'acme.de', name: 'Acme' },
      {
        workspaceId: 'w',
        runId: 'r',
        artifactSubject: { subjectType: 'company', subjectId: 'c1' },
      } as never,
    );

    const crawlUrls = calls.filter((call) => call.tool === 'crawl4ai.fetch').map((call) => call.url);
    expect(calls.some((call) => call.tool === 'http.get' && call.url === 'https://acme.de/')).toBe(true);
    // 只有锚点补抽能找到的非标准路径，且排在固定路径之前。
    expect(calls[2]).toEqual({ tool: 'http.get', url: 'https://www.acme.de/common/info/impressum.html' });
    expect(crawlUrls).toContain('https://www.acme.de/team');
  });

  it('markdown 已有 3 条人物页链接时仍用原始 HTML 补抽（M5 ava-berlin.de）', async () => {
    // 旧门槛「不足 3 条才补」会让恰好 3 条的非 Impressum 链接挡住真实 Impressum
    // （只在原始 HTML 里，如 common/info/impressum.html）。
    const calls: Array<{ tool: string; url?: string }> = [];
    const markdown =
      '[Über uns](https://acme.de/ueber-uns) [Hier finden Sie uns](https://acme.de/ueber-uns/hier-finden-sie-uns) ' +
      '[Kontakt](https://acme.de/common/info/kontakt.html)';
    const broker = {
      invoke: vi.fn(async (tool: string, input: { url?: string }) => {
        calls.push({ tool, url: input.url });
        if (tool === 'crawl4ai.fetch' && input.url === 'https://acme.de/') {
          return { data: { url: input.url, text: markdown } };
        }
        if (tool === 'http.get') {
          return {
            data: {
              status: 200,
              ok: true,
              mediaType: 'text/plain',
              finalUrl: 'https://acme.de/',
              text: '<a href="common/info/impressum.html">Impressum</a>',
            },
          };
        }
        return { data: { url: input.url, text: '' } };
      }),
    } as unknown as ExecutionBroker;
    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });

    await provider.findDecisionMakers(
      { domain: 'acme.de', name: 'Acme' },
      {
        workspaceId: 'w',
        runId: 'r',
        artifactSubject: { subjectType: 'company', subjectId: 'c1' },
      } as never,
    );

    expect(calls.some((call) => call.tool === 'http.get' && call.url === 'https://acme.de/')).toBe(true);
    expect(calls).toContainEqual({ tool: 'http.get', url: 'https://acme.de/common/info/impressum.html' });
  });
});

describe('robots 判定（M5：裸域 robots.txt 坏跳转）', () => {
  it('裸域 robots 被坏跳转误伤时改从 www origin 抓取', async () => {
    // avag-pumpen.de 的 Apache 把 robots.txt 301 到 https://www.avag-pumpen.derobots.txt
    // （少斜杠），SSRF 护栏拒绝解析 → 旧逻辑当作全站禁抓；www origin 的 robots 放行。
    robotsMock.mockImplementation(async (url: string) => !url.startsWith('https://acme.de/'));
    const calls: Array<{ tool: string; url?: string }> = [];
    const broker = {
      invoke: vi.fn(async (tool: string, input: { url?: string }) => {
        calls.push({ tool, url: input.url });
        if (tool === 'crawl4ai.fetch') {
          return { data: { url: input.url, text: 'short page' } };
        }
        if (tool === 'http.get') {
          return {
            data: {
              status: 200,
              ok: true,
              mediaType: 'text/plain',
              finalUrl: 'https://www.acme.de/',
              text: '<a href="/team">Team</a>',
            },
          };
        }
        return { data: { url: input.url, text: '' } };
      }),
    } as unknown as ExecutionBroker;
    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });

    await provider.findDecisionMakers(
      { domain: 'acme.de', name: 'Acme' },
      {
        workspaceId: 'w',
        runId: 'r',
        artifactSubject: { subjectType: 'company', subjectId: 'c1' },
      } as never,
    );

    expect(robotsMock).toHaveBeenCalledWith('https://acme.de/', expect.anything());
    expect(robotsMock).toHaveBeenCalledWith('https://www.acme.de/', expect.anything());
    // 首页抓取改从 robots 放行的 www origin 开始。
    const firstCrawl = calls.find((call) => call.tool === 'crawl4ai.fetch');
    expect(firstCrawl?.url).toBe('https://www.acme.de/');
  });

  it('存储域名自带 www 时对称回退到裸域', async () => {
    robotsMock.mockImplementation(async (url: string) => !url.startsWith('https://www.acme.de/'));
    const calls: Array<{ tool: string; url?: string }> = [];
    const broker = {
      invoke: vi.fn(async (tool: string, input: { url?: string }) => {
        calls.push({ tool, url: input.url });
        if (tool === 'crawl4ai.fetch') {
          return { data: { url: input.url, text: 'short page' } };
        }
        if (tool === 'http.get') {
          return {
            data: {
              status: 200,
              ok: true,
              mediaType: 'text/plain',
              finalUrl: 'https://acme.de/',
              text: '<a href="/team">Team</a>',
            },
          };
        }
        return { data: { url: input.url, text: '' } };
      }),
    } as unknown as ExecutionBroker;
    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });

    await provider.findDecisionMakers(
      { domain: 'www.acme.de', name: 'Acme' },
      {
        workspaceId: 'w',
        runId: 'r',
        artifactSubject: { subjectType: 'company', subjectId: 'c1' },
      } as never,
    );

    expect(robotsMock).toHaveBeenCalledWith('https://www.acme.de/', expect.anything());
    expect(robotsMock).toHaveBeenCalledWith('https://acme.de/', expect.anything());
    const firstCrawl = calls.find((call) => call.tool === 'crawl4ai.fetch');
    expect(firstCrawl?.url).toBe('https://acme.de/');
  });

  it('两个 origin 都被 robots 拒绝时才放弃', async () => {
    robotsMock.mockResolvedValue(false);
    const broker = { invoke: vi.fn() } as unknown as ExecutionBroker;
    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });

    const people = await provider.findDecisionMakers(
      { domain: 'acme.de', name: 'Acme' },
      { workspaceId: 'w', runId: 'r' } as never,
    );

    expect(people).toEqual([]);
    expect((broker.invoke as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });
});

describe('首页兜底抽取（M5：团队只出现在首页的小站）', () => {
  it('选定人物页抽不到人时抽取首页自身，并过滤机构名', async () => {
    // jaeckel-ohg.de 的 geschäftsführende Gesellschafter 只在首页团队区块出现，
    // Impressum 页没有具名人；选定页全空时首页文本应作为最后的抽取目标。
    const homeMarkdown = `HOMEPAGE-TEAM-BLOCK Unser Team: ${'细节 '.repeat(60)}`;
    const broker = {
      invoke: vi.fn(async (tool: string, input: { url?: string }) => {
        if (tool === 'crawl4ai.fetch' && input.url === 'https://acme.de/') {
          return { data: { url: input.url, text: homeMarkdown } };
        }
        if (tool === 'crawl4ai.fetch') {
          // 选定的人物页抓取为空（无具名人 / 反爬空壳）。
          return { data: { url: input.url, text: '' } };
        }
        if (tool === 'http.get') {
          return {
            data: {
              status: 200,
              ok: true,
              mediaType: 'text/plain',
              finalUrl: 'https://acme.de/',
              text: '<a href="/team">Team</a>',
            },
          };
        }
        return { data: { url: input.url, text: '' } };
      }),
    } as unknown as ExecutionBroker;
    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });

    const people = await provider.findDecisionMakers(
      { domain: 'acme.de', name: 'Acme' },
      {
        workspaceId: 'w',
        runId: 'r',
        artifactSubject: { subjectType: 'company', subjectId: 'c1' },
      } as never,
    );

    expect(people).toHaveLength(1);
    expect(people[0]!.fullName).toBe('Home Person');
    expect(people[0]!.sourcePage).toBe('https://acme.de/');
  });

  it('选定页已有人时不额外抽取首页（控制成本）', async () => {
    const homeMarkdown = `HOMEPAGE-TEAM-BLOCK Unser Team: ${'细节 '.repeat(60)}`;
    const broker = {
      invoke: vi.fn(async (tool: string, input: { url?: string }) => {
        if (tool === 'crawl4ai.fetch' && input.url === 'https://acme.de/') {
          return { data: { url: input.url, text: homeMarkdown } };
        }
        if (tool === 'crawl4ai.fetch') {
          return {
            data: { url: input.url, text: `PAGE-PEOPLE 员工页文本 ${'细节 '.repeat(40)}` },
          };
        }
        if (tool === 'http.get') {
          return {
            data: {
              status: 200,
              ok: true,
              mediaType: 'text/plain',
              finalUrl: 'https://acme.de/',
              text: '<a href="/team">Team</a>',
            },
          };
        }
        return { data: { url: input.url, text: '' } };
      }),
    } as unknown as ExecutionBroker;
    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });

    const people = await provider.findDecisionMakers(
      { domain: 'acme.de', name: 'Acme' },
      {
        workspaceId: 'w',
        runId: 'r',
        artifactSubject: { subjectType: 'company', subjectId: 'c1' },
      } as never,
    );

    // 页面已抽到人 → 首页兜底不触发：结果里只有页面来源的人，没有 Home Person。
    expect(people).toHaveLength(1);
    expect(people[0]!.fullName).toBe('Page Person');
    expect(people[0]!.sourcePage).toBe('https://acme.de/team');
  });
});

describe('DecisionMakerProvider execution envelope', () => {
  it('projects at most 25 contacts from an untrusted aggregate result', () => {
    const people = Array.from({ length: 26 }, (_, index) => ({
      fullName: `Person ${index}`,
      personalData: true,
      sourcePage: `https://acme.example/people/${index}`,
    }));

    expect(DecisionMakerProvider.toContactRecords(people)).toHaveLength(25);
  });
});

describe('statutory disclosure extraction', () => {
  const home = 'https://sunforge.example/';
  const legal = `${home}impressum.html`;
  const ctx = {
    workspaceId: 'test-workspace',
    runId: 'test-run',
    artifactSubject: { subjectType: 'company', subjectId: 'test-company' },
  } as never;

  function providerForLegalPage(html: string, finalUrl = legal, linked = true) {
    const broker = {
      invoke: vi.fn(async (tool: string, { url }: { url: string }) => {
        if (tool === 'crawl4ai.fetch' && url === home) {
          return { data: { url, text: linked ? `[Impressum](${legal})` : '' } };
        }
        if (tool === 'http.get' && (url === legal || (!linked && url === `${home}impressum`))) {
          return { data: { status: 200, ok: true, mediaType: 'text/plain', text: html, finalUrl } };
        }
        if (tool === 'crawl4ai.fetch') return { data: { url, text: html } };
        return { data: { status: 404, ok: false, mediaType: 'text/plain', text: '' } };
      }),
    } as unknown as ExecutionBroker;
    return new DecisionMakerProvider({ gateway: {} as never, broker });
  }

  it.each([true, false])('keeps a short verified disclosure role and its final URL (linked=%s)', async (linked) => {
    vi.mocked(executeStructuredTaskWithRuntime).mockClear();
    const finalUrl = 'https://www.sunforge.example/impressum.html';
    const provider = providerForLegalPage(
      '<p><strong>Vertreten durch</strong> Mira Levin</p>',
      finalUrl,
      linked,
    );
    const people = await provider.findDecisionMakers({ domain: 'sunforge.example', country: 'DE' }, ctx);

    expect(people).toEqual([
      expect.objectContaining({
        fullName: 'Mira Levin',
        title: 'Vertretungsberechtigte Person',
        sourcePage: finalUrl,
        contentHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
        isTargetRole: true,
        buyingRole: 'decision_maker',
        seniority: 'c_level',
        personalData: true,
      }),
    ]);
    expect(executeStructuredTaskWithRuntime).not.toHaveBeenCalled();
  });

  it('classifies German Geschäftsführer / CFO from Impressum as target-role decision_maker and strips pure org-name titles', async () => {
    vi.mocked(executeStructuredTaskWithRuntime).mockClear();
    const provider = providerForLegalPage(
      '<p>Geschäftsführer: Joachim Goldbeck, Tobias Schüßler</p>',
      'https://www.sunforge.example/impressum.html',
      true,
    );
    const people = await provider.findDecisionMakers({ domain: 'sunforge.example', country: 'DE' }, ctx);
    expect(people).toHaveLength(2);
    expect(people.every((p) => p.isTargetRole && p.buyingRole === 'decision_maker')).toBe(true);

    // Org-name-as-title hygiene on LLM extraction
    vi.mocked(executeStructuredTaskWithRuntime).mockResolvedValueOnce({
      data: {
        people: [
          { full_name: 'Anna Berg', title: 'GOLDBECK SOLAR Group', is_target_role: false },
          { full_name: 'Stefan Klein', title: 'CFO der GOLDBECK SOLAR GmbH', is_target_role: false },
        ],
      },
    } as never);
    const teamBroker = {
      invoke: vi.fn(async (tool: string, { url }: { url: string }) => {
        if (tool === 'crawl4ai.fetch' && url === home) {
          return { data: { url, text: `[Team](${home}team)` } };
        }
        if (tool === 'crawl4ai.fetch' && url === `${home}team`) {
          return { data: { url, text: `Management team ${'details '.repeat(30)}` } };
        }
        return { data: { status: 404, ok: false, text: '' } };
      }),
    } as unknown as ExecutionBroker;
    const teamProvider = new DecisionMakerProvider({ gateway: {} as never, broker: teamBroker });
    const teamPeople = await teamProvider.findDecisionMakers({ domain: 'sunforge.example', country: 'DE' }, ctx);
    const anna = teamPeople.find((p) => p.fullName === 'Anna Berg');
    const stefan = teamPeople.find((p) => p.fullName === 'Stefan Klein');
    expect(anna?.title).toBeUndefined();
    expect(stefan?.title).toBe('CFO der GOLDBECK SOLAR GmbH');
    expect(stefan?.isTargetRole).toBe(true);
    expect(stefan?.buyingRole).toBe('decision_maker');
  });

  it('does not send a verified legal page containing only editorial contacts to role inference', async () => {
    vi.mocked(executeStructuredTaskWithRuntime).mockClear();
    const provider = providerForLegalPage(
      `<p>Verantwortlich für redaktionelle Inhalte: Mira Levin</p><p>PAGE-PEOPLE ${'Rechtliche Hinweise '.repeat(12)}</p>`,
    );
    const people = await provider.findDecisionMakers({ domain: 'sunforge.example', country: 'DE' }, ctx);

    expect(people).toEqual([]);
    expect(executeStructuredTaskWithRuntime).not.toHaveBeenCalled();
  });

  it('drops legal evidence after an off-site redirect', async () => {
    const provider = providerForLegalPage(
      `<p>Geschäftsführer: Mira Levin</p><p>PAGE-PEOPLE ${'Rechtliche Hinweise '.repeat(12)}</p>`,
      'https://unrelated.example/impressum.html',
    );
    const people = await provider.findDecisionMakers({ domain: 'sunforge.example', country: 'DE' }, ctx);

    expect(people).toEqual([]);
  });
});

describe('DecisionMakerProvider Batch 1.4-D multilingual HTTP-first & www TLS recovery', () => {
  it('picks Italian localized paths and skips HTTP 404 guessed pages without spawning crawl4ai', async () => {
    const calls: Array<{ tool: string; url?: string }> = [];
    const broker = {
      invoke: vi.fn(async (tool: string, input: { url?: string }) => {
        calls.push({ tool, url: input.url });
        if (tool === 'crawl4ai.fetch' && input.url === 'https://duowatt.it/') {
          return { data: { url: input.url, text: 'short home' } };
        }
        if (tool === 'http.get' && input.url === 'https://duowatt.it/') {
          return { data: { status: 200, ok: true, finalUrl: 'https://duowatt.it/', text: '<html><body>Home</body></html>' } };
        }
        if (tool === 'http.get' && input.url === 'https://duowatt.it/chi-siamo') {
          return {
            data: {
              status: 200,
              ok: true,
              text: `<html><body>PAGE-PEOPLE ${'Chi siamo responsabile acquisti '.repeat(25)}</body></html>`,
            },
          };
        }
        if (tool === 'http.get') {
          return { data: { status: 404, ok: false, text: 'Not Found' } };
        }
        return { data: { url: input.url, text: '' } };
      }),
    } as unknown as ExecutionBroker;

    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });
    const people = await provider.findDecisionMakers(
      { domain: 'duowatt.it', name: 'Duowatt S.r.l.', country: 'IT' },
      { workspaceId: 'w', runId: 'r', artifactSubject: { subjectType: 'company', subjectId: 'c1' } } as never,
    );

    const crawlUrls = calls.filter((c) => c.tool === 'crawl4ai.fetch').map((c) => c.url);
    const httpUrls = calls.filter((c) => c.tool === 'http.get').map((c) => c.url);
    expect(httpUrls).toContain('https://duowatt.it/contatti');
    expect(httpUrls).toContain('https://duowatt.it/chi-siamo');
    expect(httpUrls).not.toContain('https://duowatt.it/impressum');
    // Only the homepage ever touched crawl4ai; guessed 404 and rich HTTP 200 stayed off Chromium.
    expect(crawlUrls).toEqual(['https://duowatt.it/']);
    expect(people.map((p) => p.fullName)).toEqual(['Page Person']);
  });

  it('recovers via www. when apex TLS fails (coenergia.com)', async () => {
    const calls: Array<{ tool: string; url?: string }> = [];
    const broker = {
      invoke: vi.fn(async (tool: string, input: { url?: string }) => {
        calls.push({ tool, url: input.url });
        if (input.url === 'https://coenergia.com/') {
          throw new Error('ERR_TLS_CERT_ALTNAME_INVALID');
        }
        if (tool === 'crawl4ai.fetch' && input.url === 'https://www.coenergia.com/') {
          return { data: { url: input.url, text: 'short home' } };
        }
        if (tool === 'http.get' && input.url === 'https://www.coenergia.com/') {
          return {
            data: {
              status: 200,
              ok: true,
              finalUrl: 'https://www.coenergia.com/',
              text: '<a href="/chi-siamo">Chi siamo</a>',
            },
          };
        }
        if (tool === 'crawl4ai.fetch' && input.url === 'https://www.coenergia.com/chi-siamo') {
          return { data: { url: input.url, text: `PAGE-PEOPLE ${'Team '.repeat(40)}` } };
        }
        return { data: { status: 404, ok: false, text: '' } };
      }),
    } as unknown as ExecutionBroker;

    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });
    const people = await provider.findDecisionMakers(
      { domain: 'coenergia.com', name: 'Coenergia S.r.l.', country: 'IT' },
      { workspaceId: 'w', runId: 'r', artifactSubject: { subjectType: 'company', subjectId: 'c1' } } as never,
    );

    expect(calls.some((c) => c.tool === 'crawl4ai.fetch' && c.url === 'https://www.coenergia.com/')).toBe(true);
    expect(people.map((p) => p.fullName)).toEqual(['Page Person']);
  });

  it('discovers real people pages via /sitemap.xml when homepage HTML exposes no management/team links', async () => {
    const calls: Array<{ tool: string; url?: string }> = [];
    const broker = {
      invoke: vi.fn(async (tool: string, input: { url?: string }) => {
        calls.push({ tool, url: input.url });
        if (tool === 'crawl4ai.fetch' && input.url === 'https://js-nav.it/') {
          return { data: { url: input.url, text: 'short home' } };
        }
        if (tool === 'http.get' && input.url === 'https://js-nav.it/') {
          return { data: { status: 200, ok: true, finalUrl: 'https://js-nav.it/', text: '<html><body><div id="nav"></div></body></html>' } };
        }
        if (tool === 'http.get' && input.url === 'https://js-nav.it/sitemap.xml') {
          return {
            data: {
              status: 200,
              ok: true,
              text: '<urlset><url><loc>https://js-nav.it/prodotti</loc></url><url><loc>https://js-nav.it/azienda/direzione</loc></url></urlset>',
            },
          };
        }
        if (tool === 'http.get' && input.url === 'https://js-nav.it/azienda/direzione') {
          return {
            data: {
              status: 200,
              ok: true,
              text: `<html><body>PAGE-PEOPLE ${'Direzione generale acquisti fotovoltaico '.repeat(25)}</body></html>`,
            },
          };
        }
        return { data: { status: 404, ok: false, text: 'Not Found' } };
      }),
    } as unknown as ExecutionBroker;

    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });
    const people = await provider.findDecisionMakers(
      { domain: 'js-nav.it', name: 'JS Nav S.r.l.', country: 'IT' },
      { workspaceId: 'w', runId: 'r', artifactSubject: { subjectType: 'company', subjectId: 'c1' } } as never,
    );

    expect(calls.some((c) => c.tool === 'http.get' && c.url === 'https://js-nav.it/sitemap.xml')).toBe(true);
    expect(calls.some((c) => c.tool === 'http.get' && c.url === 'https://js-nav.it/azienda/direzione')).toBe(true);
    expect(people.map((p) => p.fullName)).toEqual(['Page Person']);
  });
});

describe('DecisionMakerProvider real guarded-http TLS ECONNRESET handling', () => {
  const servers: NetServer[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) => new Promise<void>((resolve) => server.close(() => resolve())),
      ),
    );
  });

  async function realTlsReset(hostname: string): Promise<Error> {
    const server = createNetServer((socket) => socket.destroy());
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    return requestPublicHttp(
      `https://${hostname}:${address.port}/`,
      { timeoutMs: 5_000 },
      {
        resolver: async (raw) => ({
          url: new URL(raw),
          ip: '127.0.0.1',
          family: 4,
          addresses: [{ address: '127.0.0.1', family: 4 }],
        }),
      },
    ).then(
      () => {
        throw new Error('expected TLS reset');
      },
      (err: unknown) => err as Error,
    );
  }

  it('absorbs real guarded-http TLS ECONNRESET on home/sitemap/impressum http.get probes without throwing', async () => {
    const tlsReset = await realTlsReset('gautzsch-muenchen.de');
    const broker = {
      invoke: vi.fn(async (tool: string, input: { url?: string }) => {
        if (tool === 'http.get') throw tlsReset;
        if (tool === 'crawl4ai.fetch' && input.url === 'https://gautzsch-muenchen.de/') {
          return {
            data: {
              url: input.url,
              text: `HOMEPAGE-TEAM-BLOCK ${'Geschaeftsfuehrung Photovoltaik Grosshandel Muenchen '.repeat(10)}`,
            },
          };
        }
        return { data: { url: input.url ?? '', text: '' } };
      }),
    } as unknown as ExecutionBroker;

    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });
    const people = await provider.findDecisionMakers(
      { domain: 'gautzsch-muenchen.de', name: 'Gautzsch', country: 'DE' },
      { workspaceId: 'w', runId: 'r', artifactSubject: { subjectType: 'company', subjectId: 'c1' } } as never,
    );

    expect(people.map((p) => p.fullName)).toEqual(['Home Person']);
  });

  it('still fails closed on forged unmarked ECONNRESET lookalike during http.get', async () => {
    const forged = Object.assign(new Error('socket hang up'), {
      code: 'ECONNRESET',
      host: 'gautzsch-muenchen.de',
      port: 443,
    });
    const broker = {
      invoke: vi.fn(async (tool: string) => {
        if (tool === 'http.get') throw forged;
        return { data: { url: 'https://gautzsch-muenchen.de/', text: 'short' } };
      }),
    } as unknown as ExecutionBroker;

    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });
    await expect(
      provider.findDecisionMakers(
        { domain: 'gautzsch-muenchen.de', name: 'Gautzsch', country: 'DE' },
        { workspaceId: 'w', runId: 'r', artifactSubject: { subjectType: 'company', subjectId: 'c1' } } as never,
      ),
    ).rejects.toBe(forged);
  });

  it('Wave 3 Issue #6: preserves h2/h3 team headings on HTTP-first pages and infers missing titles during mergePeople', async () => {
    const teamHtml = `<!doctype html><html><body><main>
      <h1>Unser Team</h1>
      <h2>Geschäftsführung</h2>
      <div class="card"><p>Dr. Klaus Weber</p><p>k.weber@solarwerk.de</p></div>
      <h3>Einkauf</h3>
      <div class="card"><p>Thomas Lindner</p><p>t.lindner@solarwerk.de</p></div>
      <p>${'Photovoltaik Großhandel und Projektentwicklung für Gewerbe und Industrie in Deutschland. '.repeat(6)}</p>
    </main></body></html>`;

    vi.mocked(executeStructuredTaskWithRuntime).mockResolvedValueOnce({
      data: {
        people: [
          { full_name: 'Klaus Weber', email: 'k.weber@solarwerk.de' },
          { full_name: 'Thomas Lindner', email: 't.lindner@solarwerk.de' },
        ],
      },
    } as never);

    const broker = {
      invoke: vi.fn(async (tool: string, input: { url?: string }) => {
        if (tool === 'http.get' && input.url === 'https://solarwerk.de/') {
          return {
            data: {
              status: 200,
              ok: true,
              text: '<html><body><div id="nav"></div></body></html>',
              finalUrl: input.url,
            },
          };
        }
        if (tool === 'http.get' && input.url === 'https://solarwerk.de/kontakt') {
          return { data: { status: 200, ok: true, text: teamHtml, finalUrl: input.url } };
        }
        if (tool === 'http.get') {
          return { data: { status: 404, ok: false, text: '', finalUrl: input.url } };
        }
        return { data: { url: input.url ?? '', text: 'short' } };
      }),
    } as unknown as ExecutionBroker;

    const provider = new DecisionMakerProvider({ gateway: {} as never, broker });
    const people = await provider.findDecisionMakers(
      { domain: 'solarwerk.de', name: 'Solarwerk GmbH', country: 'DE' },
      { workspaceId: 'w', runId: 'r', artifactSubject: { subjectType: 'company', subjectId: 'c1' } } as never,
    );

    expect(people).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fullName: 'Klaus Weber',
          title: 'Geschäftsführung',
          isTargetRole: true,
        }),
        expect.objectContaining({
          fullName: 'Thomas Lindner',
          title: 'Einkauf',
          department: 'procurement',
          isTargetRole: true,
        }),
      ]),
    );
  });
});
