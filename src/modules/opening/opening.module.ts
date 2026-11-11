import { Module } from '@nestjs/common';
import { OpeningController } from './opening.controller';
import { OpeningService } from './opening.service';
import { OfficeCashModule } from '../office-cash/office-cash.module';

@Module({
  imports: [OfficeCashModule],
  controllers: [OpeningController],
  providers: [OpeningService],
})
export class OpeningModule {}
