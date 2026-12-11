import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ConfigService } from '@nestjs/config';
import { Logger as PinoNestLogger } from 'nestjs-pino';
import fastifyHelmet from '@fastify/helmet';
import fastifyCors from '@fastify/cors';
import fastifyCookie from '@fastify/cookie';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { TransformInterceptor } from './common/interceptors/transform.interceptor';
import { SERVICE_METADATA } from './common/constants/service.constant';
import { assertRequiredSecrets } from './common/utils/required-secrets.util';
import { assertCorsConfig, corsOrigin, helmetOptions, registerNoStore, trustProxyHops } from './common/utils/http-security.util';
import { logFatalCrashes, rootLogger, useJsonLoggerFromBoot } from './infrastructure/logging/logger.config';
import { registerRequestLogging } from './infrastructure/logging/request-logging';

async function bootstrap() {
  logFatalCrashes();
  useJsonLoggerFromBoot();
  assertRequiredSecrets();
  assertCorsConfig();

  const logger = new Logger('CustomerReceivablesService');
  const fastifyAdapter = new FastifyAdapter({
    logger: false,
    trustProxy: trustProxyHops(),
  });

  registerRequestLogging(fastifyAdapter.getInstance());
  registerNoStore(fastifyAdapter.getInstance());

  // abortOnError off: a refused start rejects here and exits with code 1
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    fastifyAdapter,
    { bufferLogs: true, abortOnError: false },
  );
  app.useLogger(app.get(PinoNestLogger));

  const configService = app.get(ConfigService);
  const port = configService.get<number>('PORT', SERVICE_METADATA.port);

  await app.register(fastifyHelmet as any, helmetOptions());
  await app.register(fastifyCors as any, {
    origin: corsOrigin(),
    credentials: true,
    methods: ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE', 'OPTIONS'],
    exposedHeaders: ['X-Request-Id'],
  });
  await app.register(fastifyCookie as any, {
    secret: configService.getOrThrow<string>('COOKIE_SECRET'),
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new TransformInterceptor());
  app.enableShutdownHooks();

  // The API description at /docs only when SWAGGER_ENABLED=true (0.2.0 piece 12): off by default, in every environment
  if (process.env.SWAGGER_ENABLED === 'true') {
    const config = new DocumentBuilder()
      .setTitle('Choice ERP: Customer & Receivables Service')
      .setDescription('Customer master, credit standing, bill-wise ledger, collections, receipts and counter cash desk APIs')
      .setVersion(SERVICE_METADATA.version)
      .addBearerAuth()
      .addCookieAuth('access_token')
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('docs', app, document);
  }

  await app.listen(port, '0.0.0.0');
  logger.log(`customer-receivables-service running on port ${port} [Fastify Engine]`);
}

bootstrap().catch((err: Error) => {
  rootLogger().fatal({ context: 'Bootstrap' }, `Refused to start: ${err.message}`);
  process.exit(1);
});
