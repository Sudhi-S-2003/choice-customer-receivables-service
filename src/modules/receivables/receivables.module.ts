import { Module } from '@nestjs/common';
import { ReceivablesController } from './receivables.controller';
import { ReceivablesService } from './receivables.service';
import { ReceiptLedgerService } from './receipt-ledger.service';
import { LogisticsEventsConsumer } from './logistics-events.consumer';
import { NumberingEventsConsumer } from './numbering-events.consumer';
import { CustomersModule } from '../customers/customers.module';
import { CounterModule } from '../counter/counter.module';
import { OfficeCashModule } from '../office-cash/office-cash.module';
import { TallyReceiptService } from './tally-receipt.service';

@Module({
  imports: [CustomersModule, CounterModule, OfficeCashModule],
  controllers: [ReceivablesController],
  providers: [ReceivablesService, ReceiptLedgerService, TallyReceiptService, LogisticsEventsConsumer, NumberingEventsConsumer],
  exports: [ReceivablesService],
})
export class ReceivablesModule {}
