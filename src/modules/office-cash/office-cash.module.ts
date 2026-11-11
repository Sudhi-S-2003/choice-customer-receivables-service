import { Module } from '@nestjs/common';
import { OfficeCashController } from './office-cash.controller';
import { OfficeCashService } from './office-cash.service';
import { OfficeCashBookService } from './office-cash-book.service';

@Module({
  controllers: [OfficeCashController],
  providers: [OfficeCashService, OfficeCashBookService],
  // Counter closing, the opening import and credit note refunds post to the same book
  exports: [OfficeCashBookService],
})
export class OfficeCashModule {}
