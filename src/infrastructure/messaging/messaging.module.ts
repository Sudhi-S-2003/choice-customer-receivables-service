import { Global, Module } from '@nestjs/common';
import { KafkaProducerService } from './kafka-producer.service';
import { KafkaConsumerService } from './kafka-consumer.service';
import { OutboxRelayService } from './outbox-relay.service';
import { OutboxService } from './outbox.service';

@Global()
@Module({
  providers: [KafkaProducerService, KafkaConsumerService, OutboxService, OutboxRelayService],
  exports: [KafkaConsumerService, OutboxService],
})
export class MessagingModule {}
