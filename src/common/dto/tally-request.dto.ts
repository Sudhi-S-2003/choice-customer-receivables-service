import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * POST <document>/:id/tally-request/withdraw (0.2.0 piece 13a, D2-49 amended): takes back a cancel or change that waits for Tally and
 * was not sent. The note goes on the audit line.
 */
export class WithdrawTallyRequestDto {
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(500)
  note?: string;
}
