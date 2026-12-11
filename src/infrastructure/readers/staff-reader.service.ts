import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
// The pg-reader pattern first: dates as YYYY-MM-DD text, instants as Dates, whatever the process zone
import './pg-types';
import { Pool } from 'pg';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { noRowForNonUuid, isUuid } from '../../common/utils/uuidv7.util';

/**
 * Direct read-only access to choice_auth_db (AGENT.md 3.5): the published contract view v_staff_directory, as the
 * read-only role. Never the owner's tables, never writes.
 */
@Injectable()
export class StaffReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(StaffReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: config.get<string>('AUTH_READ_DATABASE_URL'),
      max: Number(config.get<string>('AUTH_READ_POOL_MAX', '5')),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 3_000,
      // 2 s: the reader role's own default, set by its owner (contract-views.sql). PgBouncer passes no startup setting,
      // so the limit lives in PostgreSQL. This is only the client's own wait, a little longer
      query_timeout: 3_000,
      application_name: 'customer-receivables-service',
    });
    noRowForNonUuid(this.pool, this.logger);
    this.pool.on('error', (err) => this.logger.error(`Staff read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  /** Names by staff id. An id that is not staff, such as "system", is simply absent. A failed read is a 503. */
  async namesOf(ids: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter(isUuid))];
    if (unique.length === 0) return new Map();
    try {
      const { rows } = await this.pool.query(`SELECT user_id, name FROM v_staff_directory WHERE user_id = ANY($1::uuid[])`, [unique]);
      return new Map(rows.map((r) => [r.user_id, r.name]));
    } catch (err: any) {
      this.logger.error(`choice_auth_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Staff data is temporarily unavailable',
      });
    }
  }
}
