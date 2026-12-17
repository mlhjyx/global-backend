import type { CommunicationRequest } from '@global/contracts';
import { buildStubCommunicationEnvelope } from './communication-stub-envelope';
import { isolatedTemplates } from './communication-template-data';

export function communicationTemplate(req: CommunicationRequest) {
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.COMMUNICATION_MODE !== 'stub' ||
    process.env.COMMUNICATION_BILLING_LAB !== '1'
  ) {
    throw new Error('COMMUNICATION_LAB_DISABLED');
  }
  // Use the same separation as CommunicationStub.separateInput. Never return message data.
  const { task, taskVersion } = buildStubCommunicationEnvelope(req).systemTask;
  const definition = isolatedTemplates[task];
  if (!definition || definition.taskVersion !== taskVersion) throw new Error('COMMUNICATION_VERSION_INVALID');
  return Object.freeze({ task, ...definition });
}
