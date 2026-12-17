import { extractCommitmentStub } from './commitment-stub';
import {
  buildStubCommunicationEnvelope,
  type StubCommunicationEnvelope,
} from './communication-stub-envelope';
import { Injectable } from '@nestjs/common';
import type { CommunicationRequest } from '@global/contracts';

@Injectable()
export class CommunicationStub {
  separateInput(req: CommunicationRequest): StubCommunicationEnvelope {
    return buildStubCommunicationEnvelope(req);
  }

  async invoke(req: CommunicationRequest): Promise<unknown> {
    const envelope = this.separateInput(req);
    return this.dispatch(envelope);
  }

  private dispatch(envelope: StubCommunicationEnvelope): unknown {
    const { systemTask, externalContent } = envelope;
    const language =
      typeof systemTask.parameters.targetLanguage === 'string'
        ? systemTask.parameters.targetLanguage
        : undefined;
    const body = '[stub] Draft';
    const translation = '[stub] Translation';
    switch (systemTask.task) {
      case 'communication.whatsapp_commitment':
        return extractCommitmentStub(externalContent.segments[0].text);
      case 'communication.mail_localize':
        return { subject: '[stub] Subject', body, questions: [] };
      case 'communication.mail_analyze':
        return systemTask.parameters.mode === 'translate'
          ? { translation }
          : {
              summary: '[stub] Overview',
              intent: 'unclear',
              evidence: [],
              sourceLanguage: 'und',
              languageState: 'unknown',
            };
      case 'communication.mail_reply':
        return language
          ? { kind: 'draft', body, displayBody: body, checks: [], language }
          : { kind: 'needs_language' };
      case 'communication.whatsapp_translate':
        return {
          items: externalContent.segments.map(({ key }) => ({
            key: key as number,
            status: 'translated',
            translation,
          })),
        };
      case 'communication.whatsapp_suggest':
        return language
          ? { kind: 'suggestion', reply: body, displayReply: body, language }
          : { kind: 'needs_language' };
    }
  }
}
