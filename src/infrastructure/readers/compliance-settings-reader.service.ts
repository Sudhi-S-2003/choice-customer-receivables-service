import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { Prisma } from '@prisma/client';
import { COUNTER_RULES, CREDIT_RULES } from '../../common/constants/business.constants';

export interface CreditRules {
  warnPct: number;
  overdueGraceDays: number;
}

export interface ReceivablesSettings extends CreditRules {
  changeFloat: Prisma.Decimal;
}

/**
 * The supervisor's rules per company, from compliance's contract view v_system_settings as the read-only role
 * (AGENT.md §3.5). Read on every use, never cached: credit standing and the cash drawer are on the never-cache list
 * (AGENT.md §3.10). A compliance outage must not stop billing, so a failed read logs a warning and uses the env
 * constants. Call this before a transaction opens, never inside one.
 */
@Injectable()
export class ComplianceSettingsReaderService implements OnModuleDestroy {
  private readonly logger = new Logger(ComplianceSettingsReaderService.name);
  private readonly pool: Pool;

  constructor(config: ConfigService) {
    this.pool = new Pool({
      connectionString: config.get<string>('COMPLIANCE_READ_DATABASE_URL'),
      max: Number(config.get<string>('COMPLIANCE_READ_POOL_MAX', '5')),
      idleTimeoutMillis: 30_000,
      // Short: every failure here costs a waiting user this long before the fallback applies
      connectionTimeoutMillis: 1_000,
      statement_timeout: 1_000,
      application_name: 'customer-receivables-service',
    });
    this.pool.on('error', (err) => this.logger.error(`Compliance read pool error: ${err.message}`));
  }

  async onModuleDestroy() {
    await this.pool.end();
  }

  async getSettings(companyId: string): Promise<ReceivablesSettings> {
    try {
      const { rows } = await this.pool.query(
        `SELECT credit_warn_pct, overdue_grace_days, change_float FROM v_system_settings WHERE company_id = $1`,
        [companyId],
      );
      const row = rows[0];
      if (row) {
        // pg returns NUMERIC as string; keep exact decimals for money
        return {
          warnPct: Number(row.credit_warn_pct),
          overdueGraceDays: Number(row.overdue_grace_days),
          changeFloat: new Prisma.Decimal(row.change_float),
        };
      }
      this.logger.warn(`v_system_settings has no row for ${companyId}: using the env constants`);
    } catch (err: any) {
      this.logger.warn(`v_system_settings read failed for ${companyId}: using the env constants (${err.message})`);
    }
    return {
      warnPct: CREDIT_RULES.WARN_PCT,
      overdueGraceDays: CREDIT_RULES.OVERDUE_GRACE_DAYS,
      changeFloat: new Prisma.Decimal(COUNTER_RULES.CHANGE_FLOAT),
    };
  }
}
