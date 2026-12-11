import { Module } from '@nestjs/common';
import { ReceivablesModule } from '../receivables/receivables.module';
import { OfficeCashModule } from '../office-cash/office-cash.module';
import { CreditNotesModule } from '../credit-notes/credit-notes.module';
import { TallyOutcomesConsumer } from './tally-outcomes.consumer';
import { TallyNumbersService } from './tally-numbers.service';
import { TallyNumberCatchUpService } from './tally-number-catch-up';

// Tally's outcomes of the Cancel and Alter requests (0.2.0 piece 13a, contract 1b), and Tally's numbers (voucher.numbered, 0.2.0 step 4-3;
// the hourly catch-up of the copies made before their number came, 0.2.0 step 5-3)
@Module({
  imports: [ReceivablesModule, OfficeCashModule, CreditNotesModule],
  providers: [TallyOutcomesConsumer, TallyNumbersService, TallyNumberCatchUpService],
})
export class TallyOutcomesModule {}
