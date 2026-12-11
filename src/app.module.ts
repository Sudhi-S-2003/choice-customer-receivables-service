import { DocumentsModule } from './modules/documents/documents.module';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import { loggerModuleParams } from './infrastructure/logging/logger.config';
import { DatabaseModule } from './infrastructure/database/database.module';
import { CacheModule } from './infrastructure/cache/cache.module';
import { MessagingModule } from './infrastructure/messaging/messaging.module';
import { ReadersModule } from './infrastructure/readers/readers.module';
import { CustomersModule } from './modules/customers/customers.module';
import { CounterModule } from './modules/counter/counter.module';
import { ReceivablesModule } from './modules/receivables/receivables.module';
import { OpeningModule } from './modules/opening/opening.module';
import { OfficeCashModule } from './modules/office-cash/office-cash.module';
import { CreditNotesModule } from './modules/credit-notes/credit-notes.module';
import { TallyOutcomesModule } from './modules/tally-outcomes/tally-outcomes.module';
import { HealthModule } from './modules/health/health.module';
import { ExitAfterShutdown } from './infrastructure/shutdown/exit-after-shutdown.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    // Root module only; it is global
    LoggerModule.forRootAsync({ useFactory: loggerModuleParams }),
    DatabaseModule,
    CacheModule,
    MessagingModule,
    ReadersModule,
    CustomersModule,
    CounterModule,
    ReceivablesModule,
    OpeningModule,
    OfficeCashModule,
    CreditNotesModule,
    TallyOutcomesModule,
    DocumentsModule,
    HealthModule,
  ],
  // Ends the process once shutdown has run, if a library still holds it open (0.2.0 piece 11a)
  providers: [ExitAfterShutdown],
})
export class AppModule {}
