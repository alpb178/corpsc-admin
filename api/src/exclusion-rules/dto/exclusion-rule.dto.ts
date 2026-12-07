import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
} from 'class-validator';

export const DEVICES = ['mobile', 'tablet', 'desktop'] as const;
export const MAX_PATHS = 20;

/** A blank field means "any": stored as null, not as an empty string. */
const blankToNull = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() || null : value;

/**
 * What a visit is judged on. The values are the ones `site_event` stores, so
 * the panel can fill them straight from what it shows.
 */
export class ExclusionCriteriaDto {
  @ApiPropertyOptional({ example: 'US', description: 'ISO 3166-1 alpha-2' })
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toUpperCase() || null : value))
  @Matches(/^[A-Z]{2}$/, { message: 'El país es un código de dos letras, como US o BO' })
  country?: string | null;

  @ApiPropertyOptional({ example: 'NC', description: "Region code as the site's hosting gives it" })
  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  @MaxLength(8, { message: 'La región es un código de hasta 8 caracteres' })
  region?: string | null;

  @ApiPropertyOptional({ example: 'Raleigh' })
  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  @MaxLength(100, { message: 'La ciudad no puede pasar de 100 caracteres' })
  city?: string | null;

  @ApiPropertyOptional({ enum: DEVICES })
  @IsOptional()
  @Transform(blankToNull)
  @IsIn(DEVICES, { message: 'El dispositivo es mobile, tablet o desktop' })
  device?: string | null;

  @ApiPropertyOptional({ example: 'Chrome' })
  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  @MaxLength(32, { message: 'El navegador no puede pasar de 32 caracteres' })
  browser?: string | null;

  @ApiPropertyOptional({ example: 'Linux' })
  @IsOptional()
  @Transform(blankToNull)
  @IsString()
  @MaxLength(32, { message: 'El sistema no puede pasar de 32 caracteres' })
  os?: string | null;

  @ApiPropertyOptional({ example: ['/privacy'], description: 'Normalized paths, compared exactly' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_PATHS, { message: `Como máximo ${MAX_PATHS} páginas por regla` })
  @ArrayUnique({ message: 'Hay páginas repetidas' })
  @IsString({ each: true })
  @Matches(/^\//, { each: true, message: 'Cada página empieza por /' })
  @MaxLength(512, { each: true, message: 'Una página no puede pasar de 512 caracteres' })
  paths?: string[];

  @ApiPropertyOptional({ default: false, description: 'The visit viewed nothing outside `paths`' })
  @IsOptional()
  @IsBoolean()
  onlyPaths?: boolean;
}

export class ExclusionRuleDto extends ExclusionCriteriaDto {
  @ApiProperty({ example: 'Verificación diaria de la política de privacidad' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 80, { message: 'El nombre tiene entre 1 y 80 caracteres' })
  name!: string;

  @ApiPropertyOptional({ default: true, description: 'An inactive rule is kept but excludes nothing' })
  @IsOptional()
  @IsBoolean()
  active?: boolean;
}

export class UpdateExclusionRuleDto extends PartialType(ExclusionRuleDto) {}
