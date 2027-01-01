import { BadRequestException, ConflictException } from '@nestjs/common';
import { verticalPackRegistry, verticalPackSnapshotSchema } from '../skills/packs/vertical/vertical-pack.registry';

export { verticalPackRegistry, verticalPackSnapshotSchema };

// Rebuild the object from registry values. Never persist a caller-supplied manifest or extra keys.
export function selectedVerticalPack(value: unknown) {
  if (value === undefined) return undefined;
  try {
    const { packKey, version, digest, profileId } = verticalPackRegistry.resolve(value);
    return { packKey, version, digest, profileId };
  } catch {
    throw new BadRequestException({
      error: { code: 'INVALID_VERTICAL_PACK', message: '行业包版本或配置已失效，请刷新目录后重新选择' },
    });
  }
}

// Historical plans have SQL NULL. A version which has since been disabled may still be
// displayed on a historical receipt, but cannot be used for a new confirmation or admission.
export function activePlanPack(value: unknown) {
  if (value == null) return {};
  try {
    return { verticalPackSnapshot: selectedVerticalPack(value)! };
  } catch {
    throw new ConflictException({
      error: { code: 'PLAN_SCOPE_CHANGED', message: '计划引用的行业包已失效，请重新生成计划' },
    });
  }
}

// ApiPropertyOptional would replace the nested field list with a boolean.
export const optionalVerticalPack = { ...verticalPackSnapshotSchema, selfRequired: false };
