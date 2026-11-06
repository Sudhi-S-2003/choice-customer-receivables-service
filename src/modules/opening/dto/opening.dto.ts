import { Transform } from 'class-transformer';
import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';

export class PreviewOpeningDto {
  // The CSV file's text, as the stock import takes it
  @IsString()
  @IsNotEmpty()
  @MaxLength(1_000_000)
  csv: string;
}

export class PostOpeningDto extends PreviewOpeningDto {
  // Needed when earlier opening entries exist. Reads the raw value: implicit conversion turns "false" into true
  @IsOptional()
  @Transform(({ obj, key }) => obj[key])
  @IsBoolean()
  replace?: boolean;
}

export class PreviewOpeningQueryDto extends PaginationQueryDto {}
