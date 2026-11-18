import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { ERROR_CODES } from '../../common/constants/business.constants';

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
    this.pool.on('error', (err) => this.logger.error(`Logistics read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  async tripsOf(companyId: string, tripIds: string[]): Promise<Map<string, CrewTrip>> {
    if (tripIds.length === 0) return new Map();
    const rows = await this.query(
      `SELECT trip_id, company_id, trip_number, status, route_name, vehicle_reg, driver_id, collector_id, closed_at
         FROM v_crew_trips WHERE company_id = $1 AND trip_id = ANY($2::text[])`,
      [companyId, tripIds],
    );
    return new Map(rows.map((r) => [r.trip_id, this.toTrip(r)]));
  }

  /** How many trips name this person as their collector. */
  async countCollectorTrips(companyId: string, userId: string): Promise<number> {
    const rows = await this.query(`SELECT COUNT(*) AS n FROM v_crew_trips WHERE company_id = $1 AND collector_id = $2`, [companyId, userId]);
    return Number(rows[0]?.n ?? 0);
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
      closedAt: r.closed_at ? this.asUtc(r.closed_at) : null,
    };
  }

  // closed_at is timestamp(3) holding UTC, with no zone: pg reads it in the process's zone, so it is put back as UTC
  private asUtc(value: Date | string): Date {
    if (typeof value === 'string') return new Date(`${value.replace(' ', 'T')}Z`);
    return new Date(
      Date.UTC(value.getFullYear(), value.getMonth(), value.getDate(), value.getHours(), value.getMinutes(), value.getSeconds(), value.getMilliseconds()),
    );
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
