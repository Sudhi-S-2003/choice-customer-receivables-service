import { Global, Module } from '@nestjs/common';
import { InventoryReaderService } from './inventory-reader.service';
import { ComplianceSettingsReaderService } from './compliance-settings-reader.service';
import { LogisticsReaderService } from './logistics-reader.service';
import { OrderReaderService } from './order-reader.service';
import { ProcurementReaderService } from './procurement-reader.service';
import { StaffReaderService } from './staff-reader.service';

/**
 * Read-only pg pools onto sibling services' contract views (AGENT.md §3.5).
 */
@Global()
@Module({
  providers: [InventoryReaderService, ComplianceSettingsReaderService, LogisticsReaderService, OrderReaderService, ProcurementReaderService, StaffReaderService],
  exports: [InventoryReaderService, ComplianceSettingsReaderService, LogisticsReaderService, OrderReaderService, ProcurementReaderService, StaffReaderService],
})
export class ReadersModule {}
