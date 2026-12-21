import { isDeepStrictEqual } from 'node:util';
import { requestContactAuthority } from '../platform-authority/contact-authority';

export type ContactBinding = Readonly<{
  workspaceId: string; taskId: string; taskRunId: string; planId: string; attemptId: string;
  requestSha256: string; engineRunId: string; requestedBy: string; confirmationId: string; icpId: string;
}>;

export async function checkContactAuthority(binding: ContactBinding): Promise<boolean> {
  const grant = await requestContactAuthority(binding);
  return isDeepStrictEqual(grant, {
    allowed: true, engineRunId: binding.engineRunId?.toLowerCase(), requestSha256: binding.requestSha256,
  });
}
