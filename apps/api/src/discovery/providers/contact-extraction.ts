import { TenantConcurrencySemaphore } from '../../runtime/tenant-concurrency-semaphore';
import { L2_CONTACT_MODEL_CONCURRENCY } from '../../execution-limits/execution-envelope';
import { ModelGateway } from '../../model-gateway/model-gateway';
import {
  withUntrustedWebContentGuard,
  wrapUntrustedWebContent,
} from '../../model-gateway/untrusted-content';
import { executeStructuredTaskWithRuntime } from '../../model-runtime/structured-task-runtime-bridge';
import type { RuntimeTelemetry } from '../../model-runtime/types';
import type { ExecutionContext } from '../provider-contract';
import { stripAcademicTitles } from '../person-name';

/**
 * `contact.find_decision_makers` 契约的共享抽取入口（decision_maker 官网页与 social_presence
 * 社媒工共用）。prompt 骨架、durable schema 与失败语义只有这一份——两处调用方各自从
 * task registry 取契约并传进来，页面类型由 label 区分（"企业页面文本"/"社媒公开个人页文本"）。
 */

// Before source fan-out a four-company L2 pool could have four models on the wire.
// Keep that per-worker ceiling across decision-maker, social, and page person-contact calls, including fallback.
const l2ModelSlots = new TenantConcurrencySemaphore({
  name: 'l2-contact-model', perTenantLimit: L2_CONTACT_MODEL_CONCURRENCY,
  globalLimit: L2_CONTACT_MODEL_CONCURRENCY, acquireTimeoutMs: 0,
});

export async function withL2ContactModelSlot<T>(
  workspaceId: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  return signal ? l2ModelSlots.withTenantSlot(workspaceId, fn, signal) : fn();
}

export type ExtractedEmploymentStatus = 'current' | 'historical' | 'other_employer' | 'unknown';

export type ExtractedChannelKind = 'email' | 'phone' | 'whatsapp' | 'linkedin' | 'xing' | 'other_social';
export type ExtractedChannelOwnerScope = 'personal' | 'department' | 'switchboard' | 'hotline';

export interface ExtractedPersonChannel {
  kind?: ExtractedChannelKind;
  value?: string;
  ext?: string;
  owner_scope?: ExtractedChannelOwnerScope;
  purpose?: string;
  quote?: string;
}

export type ExtractedCompanyEntryKind =
  | 'supplier_portal'
  | 'procurement_form'
  | 'supplier_requirements'
  | 'tender_notice'
  | 'department_email'
  | 'switchboard'
  | 'hotline';

export interface ExtractedCompanyEntry {
  kind?: ExtractedCompanyEntryKind;
  value?: string;
  purpose?: string;
  quote?: string;
}

export interface ExtractedWebsitePageMetadata {
  readonly companyEntries: readonly ExtractedCompanyEntry[];
  readonly pageUpdatedAt?: string;
  readonly pageUpdatedQuote?: string;
}

interface ExtractedPeople {
  people?: {
    full_name?: string;
    title?: string;
    employment_status?: ExtractedEmploymentStatus;
    employment_quote?: string;
    business_scope?: string;
    material_groups?: string[];
    location?: string;
    languages?: string[];
    reports_to?: string;
    appointed_at?: string;
    departed_at?: string;
    tenure_quote?: string;
    channels?: ExtractedPersonChannel[];
    email?: string;
    phone?: string;
    phone_ext?: string;
    department?: string;
    seniority?: string;
    buying_role?: string;
    is_target_role?: boolean;
    evidence?: string;
  }[];
  company_entries?: ExtractedCompanyEntry[];
  page_updated_at?: string;
  page_updated_quote?: string;
}

export type ExtractedPerson = NonNullable<ExtractedPeople['people']>[number];

export interface ContactExtractionContract {
  id?: string;
  description?: string;
  model?: string;
  outputSchema?: Record<string, unknown>;
}

export interface ContactPage {
  url: string;
  text: string;
  /** 页面类型标签，进 prompt 首行（例如「企业页面文本」「社媒公开个人页文本」）。 */
  label: string;
  /** 目标公司名称（用于排除第三方客户证言/案例访谈人物）。 */
  companyName?: string;
  /** 目标公司域名（用于排除第三方客户证言/案例访谈人物）。 */
  companyDomain?: string;
}

export interface ContactSellerContext {
  seller?: string;
  target_roles?: string[];
  offering?: string;
}

/**
 * 「人名字段」带组织特征说明抽取把公司/机构当成了人（M5 评估：LinkedIn 的机构页
 * 曾以整条公司名入库）。词表只收「作为整个人名 token 出现就基本不可能是姓」的
 * 法律形式与机构词；`Co`（华人/荷兰姓氏）与 `ag` 不在其中，全大写 `AG` 与带点的
 * `Co.` 走单独的、区分大小写的规则。
 */
const ORGANIZATION_NAME_TOKENS = new Set([
  'gmbh','mbh','kg','ohg','ug','gbr','ek','inc','incorporated','ltd','limited',
  'plc','llc','corp','corporation','company','consulting','consultants','solutions',
  'services','systems','technologies','technology','engineering','engineers',
  'industries','institute','holding','holdings','group','gruppe','international',
  'sa','sas','sarl','bv','nv',
]);

export function looksLikeOrganizationName(name: string): boolean {
  if (!name) return false;
  // 全大写 AG / 带点的 Co. 几乎只出现在公司名里；混写的人名姓氏（Ag/Co）不误伤。
  if (/(?:^|\s)AG(?:\s|$)/u.test(name)) return true;
  if (/(?:^|\s)Co\.(?:\s|$)/u.test(name)) return true;
  return name
    .toLowerCase()
    .split(/[^a-z0-9äöüß]+/u)
    .filter(Boolean)
    .some((token) => ORGANIZATION_NAME_TOKENS.has(token));
}

/**
 * 抽取出的人名字段规范化：去掉括号注记（模型常写成 `Max Mustermann (Geschäftsführer)`
 * 或 `(MBA)`），剥掉名前位置的德语学术称号（`Dr.` / `Dipl.-Wirt.-Ing.` / `Ing.`…，M5 第三轮：
 * 同一人带/不带称号必须落同一存储名与去重键），剩余部分仍带机构特征才丢弃；清洗后至少两个词。
 */
export function cleanPersonName(raw: string, context?: { title?: string; text: string }): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const stripped = trimmed
    .replace(/[(（][^()（）]*[)）]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const base = stripped || trimmed;
  if (looksLikeOrganizationName(base)) return null;
  // 词数按**剥称号前**判定：保留「Dr. Müller」这类只有姓、但在源页上成对出现的条目（旧行为），
  // 落库名仍是剥过称号的形；纯称号（"Dr."）仍按单 token 拒绝。
  if (base.split(/\s+/u).filter(Boolean).length < 2) {
    if (!/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,8}$/u.test(base) ||
        !context?.title || context.title.includes(base) || !context.text.includes(base)) return null;
  }
  const candidate = stripAcademicTitles(base);
  return candidate || null;
}

export async function extractPeopleFromPage(
  gateway: ModelGateway,
  contract: ContactExtractionContract | undefined,
  page: ContactPage,
  ctx: ExecutionContext,
  sellerContext?: ContactSellerContext,
  telemetry?: RuntimeTelemetry,
  onPageMetadata?: (meta: ExtractedWebsitePageMetadata) => void,
): Promise<ExtractedPerson[]> {
  const targetCompanyLine =
    page.companyName || page.companyDomain
      ? `目标公司（仅抽取明确隶属于该公司的成员，严禁抽取第三方客户证言/案例/合作伙伴公司的发言人）：${JSON.stringify({
          ...(page.companyName ? { name: page.companyName } : {}),
          ...(page.companyDomain ? { domain: page.companyDomain } : {}),
        })}\n`
      : '';
  const websiteDirectInstructions = page.companyDomain
    ? `官网抽取要求：按采购、技术选型、生产、质量、管理、销售优先，最多返回前 20 人（严禁超 25 人）；` +
      `每人写明 employment_status（current/historical/other_employer/unknown）与最短连续原文 employment_quote，` +
      `有明示时补齐 business_scope、material_groups、location、languages、reports_to、appointed_at/departed_at/tenure_quote；` +
      `所有联系方式写入 channels[]（标清 owner_scope=personal/department/switchboard/hotline、purpose、ext 与同时含姓名和渠道值的连续原文 quote，不要重复填顶层 email/phone/evidence，见 mailto-conflict 不标 personal）；` +
      `公司级采购入口（供应商门户/采购表单/资质要求/招标公告/部门箱/总机/热线）写入 company_entries，页面更新日期写 page_updated_at/page_updated_quote；缺失字段省略。\n`
    : '';
  const extract = () => executeStructuredTaskWithRuntime<ExtractedPeople>(
    gateway,
    {
      signal: ctx.signal,
      task: contract?.id ?? 'contact.find_decision_makers',
      prompt:
        `${targetCompanyLine}` +
        `${websiteDirectInstructions}` +
        `职位抽取要求：若人物位于部门/管理层分组标题（如 ## Geschäftsführung / ## Vertrieb / ## Einkauf / ## Procurement / ## Sales）或卡片副标题下，必须将该具体职位或部门名称写入 title，不要留空。\n` +
        `卖方/ICP 上下文（用于判断谁是目标买家角色；禁止照抄进字段）：${JSON.stringify(
          sellerContext ?? {},
        ).slice(0, 600)}\n\n` +
        `${page.label}（URL: ${page.url}）：\n${wrapUntrustedWebContent(page.url, page.text)}`,
      system: withUntrustedWebContentGuard(contract?.description),
      model: contract?.model,
      schema: contract?.outputSchema ?? { required: ['people'] },
    },
    { ...ctx, durableResultSchema: 'contact-decision-makers/v1' },
    { telemetry },
  );
  const result = ctx.signal ? await l2ModelSlots.withTenantSlot(ctx.workspaceId, extract, ctx.signal) : await extract();
  if (page.companyDomain && onPageMetadata) {
    onPageMetadata({
      companyEntries: result.data?.company_entries ?? [],
      ...(result.data?.page_updated_at ? { pageUpdatedAt: result.data.page_updated_at } : {}),
      ...(result.data?.page_updated_quote ? { pageUpdatedQuote: result.data.page_updated_quote } : {}),
    });
  }
  const people: ExtractedPerson[] = [];
  for (const person of result.data?.people ?? []) {
    const name = cleanPersonName(person.full_name ?? '', page.companyDomain
      ? { title: person.title ?? undefined, text: page.text } : undefined);
    if (name === null) continue;
    people.push({ ...person, full_name: name });
  }
  return people;
}
