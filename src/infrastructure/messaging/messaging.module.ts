import { Global, Module } from '@nestjs/common';
import { KafkaProducerService } from './kafka-producer.service';
import { KafkaConsumerService } from './kafka-consumer.service';
import { ParkedEventsController } from './parked-events.controller';
import { ParkedEventsService } from './parked-events.service';
import { OutboxRelayService } from './outbox-relay.service';
import { OutboxService } from './outbox.service';
import { ParkAlertsWiring } from './park-alerts.wiring';

@Global()
@Module({
  controllers: [ParkedEventsController],
  providers: [KafkaProducerService, KafkaConsumerService, ParkedEventsService, OutboxService, OutboxRelayService, ParkAlertsWiring],
  exports: [KafkaConsumerService, OutboxService],
})
export class MessagingModule {}
