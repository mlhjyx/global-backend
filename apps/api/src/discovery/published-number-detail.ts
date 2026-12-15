import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/request-context';
import { fieldClassesForContacts, recordPersonalDataAccess } from '../compliance/personal-data-access-audit';
import {
  buildChannelActionHref,
  buildChannelCopyValue,
  buildUnifiedCompanyContactMethods,
  toUnifiedChannelSuppression,
  type StoredCompanyContactChannel,
  type UnifiedContactMethod,
  type UnifiedContactSuppression,
} from './company-channels';
import { normalizeContactPhoneType } from './contact-channel-types';
import { safeNonSocialSourceUrl } from './contact-provenance';
import {
  canonicalizeNumberValueForKey,
  equivalentE164PhoneValues,
  extractCanonicalE164FromNumberChannel,
  isNumberChannelKind,
} from './number-attribution';
import { buildChannelSuppressionLookup, NOT_SUPPRESSED_CHANNEL_STATUS } from './suppression-value';

const pendingImage = { review: 'PENDING', review_reason: 'IMAGE_OCR', source: 'image_ocr' } as const;

type UnifiedInput = Parameters<typeof buildUnifiedCompanyContactMethods>[0];

function lookupPublishedNumberStop(
  lookup: ReturnType<typeof buildChannelSuppressionLookup>,
  channel: 'phone' | 'whatsapp',
  number: string,
) {
  const exact = lookup(channel, number);
  if (exact.suppressed) return exact;
  for (const equivalent of equivalentE164PhoneValues(number)) {
    if (equivalent === number) continue;
    const match = lookup(channel, equivalent);
    if (match.suppressed) return { ...match, revocable: false };
  }
  return exact;
}

interface NumberEvidence {
  labelStatus?: string | null;
  rawLabel?: string | null;
  pageLocation?: string | null;
  attributionMethod?: string | null;
  credibilityTier?: string | null;
  confidence?: number | null;
  alsoCompanyHotline?: boolean;
}

type BaseContact = NonNullable<UnifiedInput['contacts']>[number];
type DetailContact = Omit<BaseContact, 'contactPoints'> & {
  roleStatus: string;
  contactPoints: ReadonlyArray<BaseContact['contactPoints'][number] & NumberEvidence>;
};

function attribution(evidence?: NumberEvidence) {
  return {
    labelStatus: evidence?.labelStatus ?? null,
    rawLabel: evidence?.rawLabel ?? null,
    pageLocation: evidence?.pageLocation ?? null,
    attributionMethod: evidence?.attributionMethod ?? null,
    credibilityTier: evidence?.credibilityTier ?? null,
    confidence: evidence?.confidence ?? null,
    alsoCompanyHotline: evidence?.alsoCompanyHotline ?? false,
  };
}

export async function readCanonicalContactMethods(
  tx: Prisma.TransactionClient,
  ctx: RequestContext,
  input: Omit<UnifiedInput, 'contacts'> & {
    numberBlock: UnifiedContactSuppression | null;
    contacts: readonly DetailContact[];
    storedChannels: readonly StoredCompanyContactChannel[];
  },
) {
  const { company, contacts, storedChannels, suppressions = [] } = input;
  const rows = await tx.companyContactNumber.findMany({
    where: {
      workspaceId: ctx.workspaceId,
      companyId: company.id,
      OR: [
        { lifecycleStatus: 'ACTIVE', attributionScope: { in: ['COMPANY_HOTLINE', 'UNVERIFIED'] } },
        {
          lifecycleStatus: 'PROMOTED_TO_CONTACT',
          promotionMethod: 'operator_manual_claim',
          contactId: { in: contacts.map((c) => c.id) },
        },
      ],
    },
    select: {
      id: true,
      contactId: true,
      lifecycleStatus: true,
      channel: true,
      valueCiphertext: true,
      phoneType: true,
      phoneExt: true,
      attributionScope: true,
      unassignedReason: true,
      labelStatus: true,
      rawLabelCiphertext: true,
      pageLocation: true,
      sourceType: true,
      sourceUrl: true,
      firstSeenAt: true,
      lastSeenAt: true,
      attributionMethod: true,
      credibilityTier: true,
      confidence: true,
      alsoCompanyHotline: true,
    },
    orderBy: [{ attributionScope: 'asc' }, { confidence: 'desc' }, { lastSeenAt: 'desc' }, { id: 'asc' }],
  });
  const companyBlock = input.numberBlock;
  const lookup = buildChannelSuppressionLookup(suppressions);
  const publishedNumbers = rows
    .filter((row) => row.lifecycleStatus === 'ACTIVE')
    .map((row) => {
      const value = row.valueCiphertext;
      if (
        !value ||
        !isNumberChannelKind(row.channel) ||
        (row.attributionScope !== 'COMPANY_HOTLINE' && row.attributionScope !== 'UNVERIFIED')
      ) {
        throw new Error('PUBLISHED_NUMBER_INVALID');
      }
      const number = extractCanonicalE164FromNumberChannel(row.channel, value, company.country);
      const suppression =
        companyBlock ??
        toUnifiedChannelSuppression(
          number
            ? lookupPublishedNumberStop(lookup, row.channel === 'whatsapp' ? 'whatsapp' : 'phone', number)
            : NOT_SUPPRESSED_CHANNEL_STATUS,
        );
      const outreachMode = suppression.suppressed ? ('BLOCKED' as const) : ('MANUAL_DIRECT' as const);
      const pending = row.pageLocation === 'image_ocr' && row.attributionMethod === 'image_ocr_verified';
      const verificationState = pending ? 'RISKY' as const : 'UNVERIFIED' as const;
      const options = { outreachMode, verificationState, phoneExt: row.phoneExt };
      return {
        id: row.id,
        ...(pending ? pendingImage : {}),
        scope: 'PUBLISHED_NUMBER' as const,
        publishedCategory: row.attributionScope,
        outreachPhoneE164: number,
        companyId: company.id,
        companyName: company.name,
        companyCountry: company.country ?? null,
        contactId: null,
        personFullName: null,
        personTitle: null,
        roleStatus: null,
        buyingRole: null,
        affiliationStatus: null,
        unassignedReason: row.unassignedReason,
        channel: row.channel,
        value,
        phoneType: normalizeContactPhoneType(row.phoneType) ?? null,
        phoneExt: row.phoneExt,
        emailType: null,
        sourceUrl: safeNonSocialSourceUrl(row.sourceUrl) ?? null,
        sourceType: row.sourceType,
        acquisitionMethod: null,
        firstSeenAt: row.firstSeenAt.toISOString(),
        lastSeenAt: row.lastSeenAt.toISOString(),
        ...attribution({ ...row, rawLabel: row.rawLabelCiphertext }),
        verificationState,
        subjectVerified: row.attributionScope === 'COMPANY_HOTLINE',
        suppression,
        outreachMode,
        actionHref: buildChannelActionHref(row.channel, value, options),
        copyValue: buildChannelCopyValue(row.channel, value, options),
      };
    });
  // Only the controlled detail joins private evidence. Low-scope packages use the original projection.
  const pointKey = (contactId: string, channel: string, value: string, ext: string | null) => {
    let normalized = value.trim();
    if (isNumberChannelKind(channel)) {
      const phone = extractCanonicalE164FromNumberChannel(channel, value, company.country);
      normalized = phone
        ? equivalentE164PhoneValues(phone).sort()[0]!
        : canonicalizeNumberValueForKey(channel, value);
    }
    return JSON.stringify([contactId, channel, normalized, ext]);
  };
  const claimedEvidence = new Map(
    rows.flatMap((row) =>
      row.contactId && row.valueCiphertext
        ? [
            [
              pointKey(row.contactId, row.channel, row.valueCiphertext, row.phoneExt),
              { ...row, rawLabel: row.rawLabelCiphertext },
            ] as const,
          ]
        : [],
    ),
  );
  const companyEvidence = new Map(storedChannels.map((ch) => [JSON.stringify([ch.channel, ch.value]), ch]));
  const personEvidence = new Map(
    contacts.flatMap((c) =>
      c.contactPoints.map((pt) => [pointKey(c.id, pt.type, pt.value, pt.phoneExt ?? null), pt] as const),
    ),
  );
  const roleStatusById = new Map(contacts.map((c) => [c.id, c.roleStatus]));
  const methods = buildUnifiedCompanyContactMethods(input).map((method: UnifiedContactMethod) => {
    const key = method.contactId
      ? pointKey(method.contactId, method.channel, method.value, method.phoneExt)
      : null;
    const claimed = key ? claimedEvidence.get(key) : undefined;
    const evidence = key
      ? (claimed ?? personEvidence.get(key))
      : companyEvidence.get(JSON.stringify([method.channel, method.value]));
    const pending = !claimed && method.verificationState !== 'VALID' && (
      method.contactId
        ? method.channel === 'email' && evidence?.pageLocation === 'image_ocr'
        : companyEvidence.get(JSON.stringify([method.channel, method.value]))?.review === 'PENDING'
    );
    return {
      ...method,
      ...(pending ? pendingImage : {}),
      ...attribution(isNumberChannelKind(method.channel) ? evidence : undefined),
      roleStatus: method.contactId ? (roleStatusById.get(method.contactId) ?? null) : null,
      publishedCategory: null,
      unassignedReason: null,
      ...(claimed
        ? { sourceType: claimed.sourceType, sourceUrl: safeNonSocialSourceUrl(claimed.sourceUrl) ?? null }
        : {}),
      ...(companyBlock && isNumberChannelKind(method.channel)
        ? {
            suppression: companyBlock,
            actionHref: null,
            copyValue: null,
            outreachMode: 'BLOCKED' as const,
          }
        : {}),
    };
  });
  await recordPersonalDataAccess(tx, {
    workspaceId: ctx.workspaceId,
    actorId: ctx.userId,
    actorKind: 'user',
    purpose: 'contact_discovery',
    correlationId: 'canonical_company_detail',
    companyId: company.id,
    fieldClasses: [...(contacts.length ? fieldClassesForContacts(contacts) : []), 'published_number'],
    subjectCount: contacts.length + publishedNumbers.length,
  });
  return { publishedNumbers, unifiedContactMethods: methods };
}
