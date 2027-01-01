import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsString, Length, NotContains, NotEquals } from 'class-validator';

const trimNfc = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.normalize('NFC').trim() : value;

export class UniqueOfferingDto {
  @ApiProperty({ example: '绿度母', minLength: 1, maxLength: 200 })
  @Transform(trimNfc)
  @IsString()
  @Length(1, 200)
  @NotContains('\0')
  name!: string;

  @ApiProperty({ example: 'studio-inventory', minLength: 1, maxLength: 64 })
  @Transform(trimNfc)
  @IsString()
  @Length(1, 64)
  @NotContains('\0')
  @NotEquals('legacy-name')
  identityNamespace!: string;

  @ApiProperty({ example: 'WORK-001', minLength: 1, maxLength: 200 })
  @Transform(trimNfc)
  @IsString()
  @Length(1, 200)
  @NotContains('\0')
  identityKey!: string;
}
