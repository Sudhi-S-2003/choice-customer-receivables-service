import { Global, Module } from '@nestjs/common';
import { SettingsSnapshotService } from '../settings/settings-snapshot.service';
import { InventoryReaderService } from './inventory-reader.service';
import { ComplianceSettingsReaderService } from './compliance-settings-reader.service';
import { LogisticsReaderService } from './logistics-reader.service';
import { OrderReaderService } from './order-reader.service';
import { ProcurementReaderService } from './procurement-reader.service';
import { StaffReaderService } from './staff-reader.service';
import { TallyNumberingReaderService } from './tally-numbering-reader.service';
import { TallyStateReaderService } from './tally-state-reader.service';
import { TallyNumberReaderService } from './tally-number-reader.service';

/**
 * Read-only pg pools onto sibling services' contract views (AGENT.md §3.5).
 */
@Global()
@Module({
  providers: [SettingsSnapshotService, InventoryReaderService, ComplianceSettingsReaderService, LogisticsReaderService, OrderReaderService, ProcurementReaderService, StaffReaderService, TallyStateReaderService, TallyNumberingReaderService, TallyNumberReaderService],
  exports: [SettingsSnapshotService, InventoryReaderService, ComplianceSettingsReaderService, LogisticsReaderService, OrderReaderService, ProcurementReaderService, StaffReaderService, TallyStateReaderService, TallyNumberingReaderService, TallyNumberReaderService],
})
export class ReadersModule {}
