import { Module } from '@nestjs/common';
import { CustomersController } from './customers.controller';
import { CustomersService } from './customers.service';
import { CreditStandingService } from './credit-standing.service';
import { CustomerPricesService } from './customer-prices.service';
import { OwnersController } from './owners.controller';
import { OwnersService } from './owners.service';
import { InternalCustomersController } from './internal-customers.controller';

@Module({
  controllers: [CustomersController, OwnersController, InternalCustomersController],
  providers: [CustomersService, CreditStandingService, CustomerPricesService, OwnersService],
  exports: [CustomersService, CreditStandingService],
})
export class CustomersModule {}
