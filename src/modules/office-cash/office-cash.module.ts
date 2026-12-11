import { Module } from '@nestjs/common';
import { OfficeCashController } from './office-cash.controller';
import { OfficeCashService } from './office-cash.service';
import { OfficeCashBookService } from './office-cash-book.service';

@Module({
  controllers: [OfficeCashController],
  providers: [OfficeCashService, OfficeCashBookService],
  // Counter closing, the opening import and credit note refunds post to the same book. The vouchers' Tally outcomes (0.2.0 piece 13a)
  exports: [OfficeCashBookService, OfficeCashService],
})
export class OfficeCashModule {}
