import type { CommunicationRequest } from '@global/contracts';

export const isolatedTemplates = Object.freeze({
  "communication.mail_localize": Object.freeze({
    "taskVersion": "1",
    "model": "communication-stub-v1",
    "upstream": "global-new-api/stub",
    "template": "按草稿或要点生成本地化邮件。",
    "output": "localized(subject,body,questions)"
  }),
  "communication.mail_analyze": Object.freeze({
    "taskVersion": "1",
    "model": "communication-stub-v1",
    "upstream": "global-new-api/stub",
    "template": "按模式翻译原文或提取有原文依据的概览。",
    "output": "translation | overview(summary,intent,evidence,sourceLanguage,languageState)"
  }),
  "communication.mail_reply": Object.freeze({
    "taskVersion": "1",
    "model": "communication-stub-v1",
    "upstream": "global-new-api/stub",
    "template": "根据原信和用户要点起草回复，缺目标语言时提示补充。",
    "output": "needs_language | draft(body,displayBody,checks,language)"
  }),
  "communication.whatsapp_translate": Object.freeze({
    "taskVersion": "1",
    "model": "communication-stub-v1",
    "upstream": "global-new-api/stub",
    "template": "按原始序号逐条翻译，保留失败项。",
    "output": "items[key,translated(translation) | failed]"
  }),
  "communication.whatsapp_suggest": Object.freeze({
    "taskVersion": "1",
    "model": "communication-stub-v1",
    "upstream": "global-new-api/stub",
    "template": "依据对话和用户意图给出建议，缺目标语言时提示补充。",
    "output": "needs_language | suggestion(reply,displayReply,language)"
  }),
  "communication.whatsapp_commitment": Object.freeze({
    "taskVersion": "1",
    "model": "communication-stub-v1",
    "upstream": "global-new-api/stub",
    "template": "仅提取有原文引句的承诺候选及日期提示。",
    "output": "none | candidate(quote,dateHint)"
  })
}) satisfies Record<CommunicationRequest['task'], {
  taskVersion: string;
  model: 'communication-stub-v1';
  upstream: 'global-new-api/stub';
  template: string;
  output: string;
}>;
