import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import { randomUUID } from 'node:crypto';
import type { UniqueOfferingDto } from './dto/unique-offering.dto';

// Legacy name-based paths cannot use a display name to address an individual artwork.
export const LEGACY_OFFERING_SCOPE = { objectKind: { not: 'unique' } } satisfies Prisma.OfferingWhereInput;
const UNIQUE_STORAGE_PREFIX = 'unique-artwork:';

export function isUniqueOfferingStorageName(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith(UNIQUE_STORAGE_PREFIX) &&
    isUUID(name.slice(UNIQUE_STORAGE_PREFIX.length), 'all');
}

export async function createUniqueOfferings(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
  entries: UniqueOfferingDto[] | undefined,
): Promise<void> {
  if (!entries?.length) return;
  try {
    await tx.offering.createMany({
      data: entries.map(({ name, identityNamespace, identityKey }) => {
        const id = randomUUID();
        return {
          id,
          workspaceId,
          companyId,
          // Keep the legacy unique key while displaying the supplied artwork title.
          name: `${UNIQUE_STORAGE_PREFIX}${id}`,
          displayName: name,
          objectKind: 'unique',
          offeringType: 'UNIQUE_ARTWORK',
          status: 'DRAFT',
          identityNamespace,
          identityKey,
          source: 'onboarding',
        };
      }),
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ConflictException({
        error: { code: 'OFFERING_IDENTITY_CONFLICT', message: '当前工作区已登记相同编号的孤品' },
      });
    }
    throw error;
  }
}
