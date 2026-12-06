import { inferEmailPattern } from '../discovery/email-format-learning';
import { isBusinessRoleMailbox, isRecruitmentMailbox } from '../discovery/contact-classifier';
import { isPlaceholderContact } from '../discovery/providers/contact-quality-filter';

interface VerificationCandidate {
  contactId: string;
  sourceType: string;
  value: string;
  confidence: number | null;
  emailType: string | null;
  contact: { fullName: string; title: string | null };
}

/** Input order breaks ties (creation time, then ID). A guess never receives a website vote. */
export function prioritizeVerificationEmails<T extends VerificationCandidate>(points: T[], limit: number, samples: Array<{ fullName: string; email: string }> = []): T[] {
  const published: T[] = [];
  const roles: T[] = [];
  const formats = new Map<string, Map<string, T>>();
  for (const point of points) {
    if (isRecruitmentMailbox(point.value)) continue;
    const role = isBusinessRoleMailbox(point.value) ||
      (point.emailType !== null && point.emailType !== 'other' && point.emailType !== 'personal');
    const named = !role && point.contact.fullName.trim() && !isPlaceholderContact(point.contact);
    if (point.sourceType !== 'pattern_guess') {
      if (named && (point.emailType === 'personal' ||
          point.sourceType === 'directory' ||
          inferEmailPattern([{ fullName: point.contact.fullName, email: point.value }]))) published.push(point);
      else if (role) roles.push(point);
      continue;
    }
    if (!named) continue;
    const pattern = inferEmailPattern([{ fullName: point.contact.fullName, email: point.value }]);
    if (!pattern) continue;
    const candidates = formats.get(pattern.pattern) ?? new Map<string, T>();
    const prior = candidates.get(point.contactId);
    if (!prior || (point.confidence ?? 0) > (prior.confidence ?? 0)) candidates.set(point.contactId, point);
    formats.set(pattern.pattern, candidates);
  }
  const observed = [...new Map([...samples, ...published.map(point => ({
    fullName: point.contact.fullName, email: point.value,
  }))].map(sample => [sample.email.toLowerCase(), sample])).values()];
  const learned = inferEmailPattern(observed, { requireUnique: true });
  // Repeating a guess for more people is not independent evidence of its format.
  const best = learned ? formats.get(learned.pattern)
    : formats.size === 1 ? [...formats.values()][0] : undefined;
  const guesses = [...(best?.values() ?? [])].sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0));
  return [...published, ...guesses, ...roles].slice(0, limit);
}
