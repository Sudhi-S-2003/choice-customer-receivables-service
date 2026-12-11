import { Module } from '@nestjs/common';
import { CustomersController } from './customers.controller';
import { CustomersService } from './customers.service';
import { CreditStandingService } from './credit-standing.service';
import { CustomerPricesService } from './customer-prices.service';
import { CustomerPriceEventsConsumer } from './customer-price-events.consumer';
import { CustomerPriceJobsService } from './customer-price-jobs.service';
import { CustomerPriceRulesService } from './customer-price-rules.service';
import { CustomerPriceJobsController, CustomerPricesController } from './customer-prices.controller';
import { OwnersController } from './owners.controller';
import { OwnersService } from './owners.service';
import { InternalCustomersController } from './internal-customers.controller';
import { CustomerImportService } from './customer-import.service';
import { CustomerGroupsController } from './customer-groups.controller';
import { CustomerGroupsService } from './customer-groups.service';
import { CustomerHistoryService } from './customer-history.service';

@Module({
  controllers: [CustomerGroupsController, CustomersController, CustomerPricesController, CustomerPriceJobsController, OwnersController, InternalCustomersController],
  providers: [CustomersService, CreditStandingService, CustomerPricesService, CustomerPriceRulesService, CustomerPriceJobsService, CustomerPriceEventsConsumer, OwnersService, CustomerImportService, CustomerGroupsService, CustomerHistoryService],
  exports: [CustomersService, CreditStandingService],
})
export class CustomersModule {}
