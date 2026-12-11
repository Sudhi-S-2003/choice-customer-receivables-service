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
import { ReceiptReversalService } from './receipt-reversal.service';

@Module({
  imports: [CustomersModule, CounterModule, OfficeCashModule],
  controllers: [ReceivablesController],
  providers: [ReceivablesService, ReceiptLedgerService, TallyReceiptService, ReceiptReversalService, LogisticsEventsConsumer, NumberingEventsConsumer],
  // ReceiptReversalService: the receipts' Tally outcomes (0.2.0 piece 13a)
  exports: [ReceivablesService, ReceiptReversalService],
})
export class ReceivablesModule {}
