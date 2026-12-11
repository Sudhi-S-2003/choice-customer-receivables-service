import { Module } from '@nestjs/common';
import { InventoryClient } from '../../infrastructure/clients/inventory.client';
import { OfficeCashModule } from '../office-cash/office-cash.module';
import { CreditNoteEventsConsumer } from './credit-note-events.consumer';
import { CreditNotesController } from './credit-notes.controller';
import { CreditNotesService } from './credit-notes.service';

@Module({
  imports: [OfficeCashModule],
  controllers: [CreditNotesController],
  providers: [CreditNotesService, CreditNoteEventsConsumer, InventoryClient],
  // The notes' Tally outcomes (0.2.0 piece 13a)
  exports: [CreditNotesService],
})
export class CreditNotesModule {}
