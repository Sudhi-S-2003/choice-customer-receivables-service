import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
// The pg-reader pattern first: dates as YYYY-MM-DD text, instants as Dates, whatever the process zone
import './pg-types';
import { Pool } from 'pg';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { COUNT_CAP } from '../../common/dto/bounded-list';
import { noRowForNonUuid } from '../../common/utils/uuidv7.util';

export interface CrewTrip {
  id: string;
  companyId: string;
  tripNumber: string;
  status: string;
  routeName: string | null;
  vehicleReg: string | null;
  driverId: string;
  collectorId: string | null;
  /** When the trip closed (UTC). Null while it has not closed. */
  closedAt: Date | null;
}

/**
 * Direct read-only access to choice_logistics_db (AGENT.md 3.5): v_crew_trips, as the read-only role. A trip's status
 * and collector decide who may receive its cash, so a failed read is a 503, never a guess.
 */
@Injectable()
export class LogisticsReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(LogisticsReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: config.get<string>('LOGISTICS_READ_DATABASE_URL'),
      max: Number(config.get<string>('LOGISTICS_READ_POOL_MAX', '5')),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 3_000,
      // 2 s: the reader role's own default, set by its owner (contract-views.sql). PgBouncer passes no startup setting,
      // so the limit lives in PostgreSQL. This is only the client's own wait, a little longer
      query_timeout: 3_000,
      application_name: 'customer-receivables-service',
    });
    noRowForNonUuid(this.pool, this.logger);
    this.pool.on('error', (err) => this.logger.error(`Logistics read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  async tripsOf(companyId: string, tripIds: string[]): Promise<Map<string, CrewTrip>> {
    if (tripIds.length === 0) return new Map();
    const rows = await this.query(
      `SELECT trip_id, company_id, trip_number, status, route_name, vehicle_reg, driver_id, collector_id, closed_at
         FROM v_crew_trips WHERE company_id = $1 AND trip_id = ANY($2::uuid[])`,
      [companyId, tripIds],
    );
    return new Map(rows.map((r) => [r.trip_id, this.toTrip(r)]));
  }

  /**
   * How many trips name this person as their collector, counted to COUNT_CAP at most (0.2.0 Q10): `count` stops at 1,000 and `capped`
   * says there are more. LIMIT 1001 in the subquery, so no more than that many index entries are read, on logistics' index
   * delivery_trips (companyId, collectorId).
   */
  async countCollectorTrips(companyId: string, userId: string): Promise<{ count: number; capped: boolean }> {
    const rows = await this.query(
      `SELECT COUNT(*)::int AS n FROM (SELECT 1 FROM v_crew_trips WHERE company_id = $1 AND collector_id = $2 LIMIT ${COUNT_CAP + 1}) t`,
      [companyId, userId],
    );
    const n = Number(rows[0]?.n ?? 0);
    return { count: Math.min(n, COUNT_CAP), capped: n > COUNT_CAP };
  }

  private toTrip(r: any): CrewTrip {
    return {
      id: r.trip_id,
      companyId: r.company_id,
      tripNumber: r.trip_number,
      status: r.status,
      routeName: r.route_name,
      vehicleReg: r.vehicle_reg,
      driverId: r.driver_id,
      collectorId: r.collector_id,
      // An instant: a Date at that moment, by the pg-reader pattern (pg-types.ts), whatever the process zone
      closedAt: r.closed_at ?? null,
    };
  }

  private async query(sql: string, params: unknown[]): Promise<any[]> {
    try {
      const { rows } = await this.pool.query(sql, params);
      return rows;
    } catch (err: any) {
      this.logger.error(`choice_logistics_db read failed: ${err.message}`);
      throw new ServiceUnavailableException({
        error: ERROR_CODES.DOWNSTREAM_UNAVAILABLE,
        message: 'Trip data is temporarily unavailable',
      });
    }
  }
}
