import { createHash } from 'crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * Company settings as "last known good" (0.2.0 D2-47, F15): the same file in compliance and in every service that reads
 * compliance's settings, as job-runner.ts and date.util.ts are. Compliance owns the settings and raises a per-company
 * settingsVersion with every change, in the same transaction as the choice.compliance.settings_changed event. A reading
 * service keeps one settings_snapshot row per company in its own database, and that row is the only source a request reads:
 *
 *  - Only valid values are stored (validateSettings): an invalid read is never stored. It is remembered as the highest
 *    version announced (knownVersion), which makes the snapshot "known outdated" and raises an alert.
 *  - The request path (SettingsSnapshotReader.current) reads the row, keeps it in memory for SETTINGS_MEMORY_MS, and judges
 *    it on every call. A request is refused with 503 SETTINGS_UNAVAILABLE when the snapshot is missing, invalid, verified
 *    over SETTINGS_MAX_AGE_MS ago, or known outdated. Nothing is guessed: no environment value stands in.
 *  - The refresh (SettingsRefresher.tick, every copy ticks): one run per minute across every copy. The run row
 *    (settings_refresh_runs, unique per minute, INSERT ... ON CONFLICT DO NOTHING) is the gate. It reads compliance's
 *    v_system_settings and stores each company. The event consumer stores the event's settings at once. Both write only a
 *    newer version, or mark the same version verified again (storeSettings).
 *  - Alerts, decided inside the gated run (so once, whatever the number of copies), as choice.system.settings_* events
 *    through the service's outbox, raised and resolved: no successful check for 15 minutes; a company's snapshot nearing
 *    (11 h) or past (12 h) its limit; a company known outdated. settings_alerts holds what is raised.
 *
 * The tables are fixed by this module: copy the block in settings-snapshot.md into the service's schema.prisma and its init.
 */

export const SETTINGS_MAX_AGE_MS = 12 * 3_600_000;
export const SETTINGS_EXPIRY_WARN_MS = 11 * 3_600_000;
export const SETTINGS_CHECK_ALERT_MS = 15 * 60_000;
/** A snapshot not confirmed by the last check or two is "unverified": still used, and every use is logged. */
export const SETTINGS_UNVERIFIED_MS = 2 * 60_000;
export const SETTINGS_MEMORY_MS = 5_000;
export const SETTINGS_REFRESH_EVERY_MS = 60_000;
/** How often each copy tries the minute's gate. */
export const SETTINGS_TICK_MS = 10_000;
/** Refresh run rows kept, for the check-failing alert and for looking back. */
export const SETTINGS_RUNS_KEPT_MS = 86_400_000; // a day

export const SETTINGS_TOPIC = 'compliance-settings-events';
export const SETTINGS_CHANGED_EVENT = 'choice.compliance.settings_changed';
export const SETTINGS_UNAVAILABLE = 'SETTINGS_UNAVAILABLE';
export const SETTINGS_INVALID = 'SETTINGS_INVALID';

export const SYSTEM_EVENTS_TOPIC = 'system-job-events';
export const SETTINGS_ALERTS = {
  CHECK_FAILING: 'choice.system.settings_check_failing',
  EXPIRING: 'choice.system.settings_expiring',
  EXPIRED: 'choice.system.settings_expired',
  OUTDATED: 'choice.system.settings_outdated',
} as const;
export type SettingsAlert = (typeof SETTINGS_ALERTS)[keyof typeof SETTINGS_ALERTS];

/** GST state codes a company can be registered in (compliance's gst-states.constant.ts). */
export const GST_STATE_CODES: readonly string[] = [
  '01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12', '13', '14', '15', '16', '17', '18', '19', '20', '21', '22',
  '23', '24', '26', '27', '29', '30', '31', '32', '33', '34', '35', '36', '37', '38',
];

/**
 * One company's settings, as every service holds them. Money is text with two decimals (exact, and the same text in every
 * copy, so the checksum agrees); counts and percentages are numbers.
 */
export interface CompanySettings {
  companyId: string;
  companyName: string;
  companyPhone: string;
  companyStateCode: string;
  businessTimeZone: string;
  creditWarnPct: number;
  overdueGraceDays: number;
  ewayThreshold: string;
  nearExpiryDays: number;
  rateAlertPct: number;
  changeFloat: string;
  poApprovalLimit: string;
  creditNoteLimit: string;
  pettyCashLimit: string;
  officeCashLedger: string;
  mdCashLedger: string;
}

/** A version of a company's settings: what compliance announces and what a snapshot stores. */
export interface VersionedSettings {
  version: number;
  settings: CompanySettings;
}

export type Validated = { ok: true; value: VersionedSettings } | { ok: false; companyId: string | null; version: number | null; problems: string[] };

/** A number as a database driver gives it: a number, NUMERIC as text (pg) or as a Decimal (Prisma), or a bigint. */
const numberOf = (value: unknown): number => {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') return value.trim() === '' ? NaN : Number(value);
  if (value !== null && typeof value === 'object' && typeof (value as { toFixed?: unknown }).toFixed === 'function') return Number(String(value));
  return NaN;
};
const money = (value: unknown, min: number, max: number, name: string, problems: string[]): string => {
  const n = numberOf(value);
  if (!Number.isFinite(n) || n < min || n > max || Math.round(n * 100) !== Number((n * 100).toFixed(6))) {
    problems.push(`${name} must be an amount from ${min} to ${max} with at most two decimals`);
    return '';
  }
  return n.toFixed(2);
};
const whole = (value: unknown, min: number, max: number, name: string, problems: string[]): number => {
  const n = numberOf(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    problems.push(`${name} must be a whole number from ${min} to ${max}`);
    return 0;
  }
  return n;
};
const percent = (value: unknown, min: number, max: number, name: string, problems: string[]): number => {
  const text = money(value, min, max, name, problems);
  return text === '' ? 0 : Number(text);
};
const text = (value: unknown, max: number, name: string, problems: string[], allowEmpty = false): string => {
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '') || value.length > max) {
    problems.push(`${name} must be ${allowEmpty ? 'text' : 'non-empty text'} of at most ${max} characters`);
    return '';
  }
  return value.trim();
};
const zoneOk = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat('en-IN', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

/**
 * Checks a version of a company's settings (the event's camelCase or the view's snake_case, see fromViewRow) against the
 * same rules as compliance's settings screen: required keys, ranges, ledger names present, a real GST state, a real time
 * zone. Only what passes is ever stored or used.
 */
export function validateSettings(input: { version?: unknown; settings?: Record<string, unknown> | null } | null | undefined): Validated {
  const problems: string[] = [];
  const s = (input?.settings ?? null) as Record<string, unknown> | null;
  const version = typeof input?.version === 'number' && Number.isInteger(input.version) && input.version >= 1 ? input.version : null;
  const companyId = s && typeof s.companyId === 'string' && s.companyId.trim() !== '' ? s.companyId.trim() : null;
  if (version === null) problems.push('version must be a whole number of at least 1');
  if (!s) return { ok: false, companyId, version, problems: [...problems, 'settings are missing'] };
  if (companyId === null) problems.push('companyId is missing');
  const stateCode = typeof s.companyStateCode === 'string' ? s.companyStateCode.trim() : '';
  if (!GST_STATE_CODES.includes(stateCode)) problems.push(`companyStateCode "${String(s.companyStateCode ?? '')}" is not a GST state code`);
  const zone = text(s.businessTimeZone, 64, 'businessTimeZone', problems);
  if (zone && !zoneOk(zone)) problems.push(`businessTimeZone "${zone}" is not a time zone`);
  const settings: CompanySettings = {
    companyId: companyId ?? '',
    companyName: text(s.companyName, 200, 'companyName', problems),
    companyPhone: text(s.companyPhone, 40, 'companyPhone', problems, true),
    companyStateCode: stateCode,
    businessTimeZone: zone,
    creditWarnPct: percent(s.creditWarnPct, 1, 100, 'creditWarnPct', problems),
    overdueGraceDays: whole(s.overdueGraceDays, 0, 365, 'overdueGraceDays', problems),
    ewayThreshold: money(s.ewayThreshold, 0, 9_999_999_999, 'ewayThreshold', problems),
    nearExpiryDays: whole(s.nearExpiryDays, 1, 365, 'nearExpiryDays', problems),
    rateAlertPct: whole(s.rateAlertPct, 1, 100, 'rateAlertPct', problems),
    changeFloat: money(s.changeFloat, 0, 100_000, 'changeFloat', problems),
    poApprovalLimit: money(s.poApprovalLimit, 0, 100_000_000, 'poApprovalLimit', problems),
    creditNoteLimit: money(s.creditNoteLimit, 0, 100_000_000, 'creditNoteLimit', problems),
    pettyCashLimit: money(s.pettyCashLimit, 0, 100_000_000, 'pettyCashLimit', problems),
    officeCashLedger: text(s.officeCashLedger, 100, 'officeCashLedger', problems),
    mdCashLedger: text(s.mdCashLedger, 100, 'mdCashLedger', problems),
  };
  return problems.length === 0 && version !== null ? { ok: true, value: { version, settings } } : { ok: false, companyId, version, problems };
}

/** A row of compliance's v_system_settings in the shape validateSettings reads. */
export function fromViewRow(row: Record<string, unknown>): { version: unknown; settings: Record<string, unknown> } {
  return {
    version: row.settings_version === null || row.settings_version === undefined ? undefined : numberOf(row.settings_version),
    settings: {
      companyId: row.company_id,
      companyName: row.company_name,
      companyPhone: row.company_phone,
      companyStateCode: row.company_state_code,
      businessTimeZone: row.business_time_zone,
      creditWarnPct: row.credit_warn_pct,
      overdueGraceDays: row.overdue_grace_days,
      ewayThreshold: row.eway_threshold,
      nearExpiryDays: row.near_expiry_days,
      rateAlertPct: row.rate_alert_pct,
      changeFloat: row.change_float,
      poApprovalLimit: row.po_approval_limit,
      creditNoteLimit: row.credit_note_limit,
      pettyCashLimit: row.petty_cash_limit,
      officeCashLedger: row.office_cash_ledger,
      mdCashLedger: row.md_cash_ledger,
    },
  };
}

/** The view's columns this module reads, in one place, so every copy asks the same. */
export const SETTINGS_VIEW_SQL = `SELECT company_id, company_name, company_phone, company_state_code, business_time_zone, credit_warn_pct,
  overdue_grace_days, eway_threshold, near_expiry_days, rate_alert_pct, change_float, po_approval_limit, credit_note_limit,
  petty_cash_limit, office_cash_ledger, md_cash_ledger, settings_version FROM v_system_settings ORDER BY company_id LIMIT 100`;

/** sha256 of the settings with their keys in order: the same values give the same checksum in every copy. */
export function settingsChecksum(settings: CompanySettings): string {
  const ordered = Object.fromEntries(Object.keys(settings).sort().map((k) => [k, (settings as unknown as Record<string, unknown>)[k]]));
  return createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
}

/** The event compliance sends with every change, through its outbox, keyed by the company (one partition, in order). */
export interface SettingsChangedEvent {
  eventType: typeof SETTINGS_CHANGED_EVENT;
  companyId: string;
  version: number;
  settings: CompanySettings;
  checksum: string;
  changedAt: string;
}

export function settingsChangedMessage(value: VersionedSettings, changedAt: Date) {
  const event: SettingsChangedEvent = {
    eventType: SETTINGS_CHANGED_EVENT,
    companyId: value.settings.companyId,
    version: value.version,
    settings: value.settings,
    checksum: settingsChecksum(value.settings),
    changedAt: changedAt.toISOString(),
  };
  return { topic: SETTINGS_TOPIC, key: value.settings.companyId, headers: { eventType: SETTINGS_CHANGED_EVENT }, value: event };
}

// ---------------------------------------------------------------------------------------------------------------
// The snapshot, in the reading service's own database
// ---------------------------------------------------------------------------------------------------------------

/** What this module needs of a Prisma client (or its transaction client). */
export interface SnapshotDb {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
  $executeRaw(query: Prisma.Sql): Promise<number>;
}
export interface SnapshotTxDb extends SnapshotDb {
  $transaction<R>(fn: (tx: any) => Promise<R>, options?: { maxWait?: number; timeout?: number }): Promise<R>;
}
export interface SnapshotLogger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface SnapshotRow {
  companyId: string;
  settings: CompanySettings | null;
  version: number;
  checksum: string | null;
  fetchedAt: Date | null;
  verifiedAt: Date | null;
  knownVersion: number;
  problem: string | null;
}

const SNAPSHOT_COLUMNS = Prisma.raw(`"companyId", settings, version, checksum, "fetchedAt", "verifiedAt", "knownVersion", problem`);

export async function readSnapshot(db: SnapshotDb, companyId: string): Promise<SnapshotRow | null> {
  const rows = await db.$queryRaw<SnapshotRow[]>(Prisma.sql`SELECT ${SNAPSHOT_COLUMNS} FROM settings_snapshot WHERE "companyId" = ${companyId} LIMIT 1`);
  return rows[0] ?? null;
}

export type StoreOutcome = 'STORED' | 'VERIFIED' | 'OLDER' | 'INVALID' | 'REPLACED_SAME_VERSION';

/**
 * Stores one version of a company's settings: the refresh's read of the view, or the event. Validated first: an invalid
 * version is never stored, only remembered as announced (knownVersion, problem), which refuses requests until a valid one
 * comes. A valid version is stored only when newer than the snapshot; the same version with the same checksum marks it
 * verified now. The same version with other values can only come from the view (compliance changed a value without
 * raising the version): the view is the truth, so the refresh stores it and logs an error; an event's copy is older and is
 * dropped. Each statement is guarded by its WHERE, so two copies or an event racing a refresh cannot go backwards.
 */
export async function storeSettings(
  db: SnapshotDb,
  input: { version?: unknown; settings?: Record<string, unknown> | null },
  source: 'refresh' | 'event',
  logger: SnapshotLogger,
  at: Date = new Date(),
): Promise<StoreOutcome> {
  const checked = validateSettings(input);
  if (!checked.ok) {
    if (checked.companyId === null) {
      logger.error(`Settings from the ${source} with no company were not stored: ${checked.problems.join('; ')}`);
      return 'INVALID';
    }
    const announced = checked.version ?? 0;
    const problem = `Version ${checked.version ?? '?'} from the ${source} is invalid: ${checked.problems.join('; ')}`.slice(0, 1000);
    // Remembered only: the values are never stored. A version not newer than what is held changes nothing
    await db.$executeRaw(Prisma.sql`INSERT INTO settings_snapshot ("companyId", version, "knownVersion", problem, "updatedAt") VALUES (${checked.companyId}, 0, ${announced}, ${problem}, ${at})
       ON CONFLICT ("companyId") DO UPDATE SET "knownVersion" = GREATEST(settings_snapshot."knownVersion", EXCLUDED."knownVersion"),
         problem = CASE WHEN EXCLUDED."knownVersion" > settings_snapshot.version THEN EXCLUDED.problem ELSE settings_snapshot.problem END,
         "updatedAt" = ${at}`);
    logger.error(`${checked.companyId}: ${problem}`);
    return 'INVALID';
  }
  const { version, settings } = checked.value;
  const checksum = settingsChecksum(settings);
  const json = JSON.stringify(settings);
  const inserted = await db.$executeRaw(Prisma.sql`INSERT INTO settings_snapshot ("companyId", settings, version, checksum, "fetchedAt", "verifiedAt", "knownVersion", problem, "updatedAt")
     VALUES (${settings.companyId}, ${json}::jsonb, ${version}, ${checksum}, ${at}, ${at}, ${version}, NULL, ${at}) ON CONFLICT ("companyId") DO NOTHING`);
  if (inserted === 1) return 'STORED';
  const newer = await db.$executeRaw(Prisma.sql`UPDATE settings_snapshot SET settings = ${json}::jsonb, version = ${version}, checksum = ${checksum}, "fetchedAt" = ${at}, "verifiedAt" = ${at},
       "knownVersion" = GREATEST("knownVersion", ${version}), problem = CASE WHEN "knownVersion" > ${version} THEN problem ELSE NULL END, "updatedAt" = ${at}
     WHERE "companyId" = ${settings.companyId} AND version < ${version}`);
  if (newer === 1) return 'STORED';
  const same = await db.$executeRaw(Prisma.sql`UPDATE settings_snapshot SET "verifiedAt" = GREATEST("verifiedAt", ${at}), "updatedAt" = ${at}
     WHERE "companyId" = ${settings.companyId} AND version = ${version} AND checksum = ${checksum}`);
  if (same === 1) return 'VERIFIED';
  if (source === 'refresh') {
    const replaced = await db.$executeRaw(Prisma.sql`UPDATE settings_snapshot SET settings = ${json}::jsonb, checksum = ${checksum}, "fetchedAt" = ${at}, "verifiedAt" = ${at}, "updatedAt" = ${at}
       WHERE "companyId" = ${settings.companyId} AND version = ${version} AND checksum <> ${checksum}`);
    if (replaced === 1) {
      logger.error(`${settings.companyId}: compliance shows other values under the same settings version ${version}; stored what it shows now`);
      return 'REPLACED_SAME_VERSION';
    }
  }
  return 'OLDER';
}

/** A snapshot judged for use now. */
export type Judgement =
  | { ok: true; value: VersionedSettings; verifiedAgeMs: number; unverified: boolean }
  | { ok: false; reason: 'MISSING' | 'INVALID' | 'EXPIRED' | 'OUTDATED'; message: string; version: number | null; verifiedAgeMs: number | null };

const hours = (ms: number) => (ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)} hours` : `${Math.max(0, Math.round(ms / 60_000))} minutes`);

/** Whether a snapshot may be used now: the four refusals, else the values with how long ago they were confirmed. */
export function judgeSnapshot(row: SnapshotRow | null, now: number): Judgement {
  if (!row || !row.settings || !row.verifiedAt) {
    const invalid = !!row?.problem;
    return {
      ok: false,
      reason: invalid ? 'INVALID' : 'MISSING',
      message: invalid
        ? "The company's settings from compliance are not valid, so nothing that depends on them can go ahead. An administrator must correct them on the settings screen."
        : "The company's settings have not been received from compliance yet, so nothing that depends on them can go ahead. Try again in a minute; if it stays, tell the administrator.",
      version: row ? row.version || null : null,
      verifiedAgeMs: null,
    };
  }
  const value = validateSettings({ version: row.version, settings: row.settings as unknown as Record<string, unknown> });
  const verifiedAgeMs = now - new Date(row.verifiedAt).getTime();
  if (!value.ok) {
    return { ok: false, reason: 'INVALID', message: "The company's stored settings are not valid. An administrator must check the settings screen.", version: row.version, verifiedAgeMs };
  }
  if (row.knownVersion > row.version) {
    return {
      ok: false,
      reason: 'OUTDATED',
      message: `The company's settings were changed (version ${row.knownVersion}), and this service holds only version ${row.version}. Nothing that depends on them can go ahead until the new version is received; if it stays, tell the administrator.`,
      version: row.version,
      verifiedAgeMs,
    };
  }
  if (verifiedAgeMs > SETTINGS_MAX_AGE_MS) {
    return {
      ok: false,
      reason: 'EXPIRED',
      message: `The company's settings could not be confirmed with compliance for ${hours(verifiedAgeMs)} (the limit is 12 hours). Nothing that depends on them can go ahead until compliance answers again; tell the administrator.`,
      version: row.version,
      verifiedAgeMs,
    };
  }
  return { ok: true, value: value.value, verifiedAgeMs, unverified: verifiedAgeMs > SETTINGS_UNVERIFIED_MS };
}

export function settingsUnavailable(companyId: string, judgement: Extract<Judgement, { ok: false }>) {
  return new ServiceUnavailableException({
    error: SETTINGS_UNAVAILABLE,
    message: judgement.message,
    details: { companyId, reason: judgement.reason, version: judgement.version, verifiedMinutesAgo: judgement.verifiedAgeMs === null ? null : Math.round(judgement.verifiedAgeMs / 60_000) },
  });
}

/**
 * The request path: the company's settings from the snapshot row only (never compliance), kept in memory for at most
 * SETTINGS_MEMORY_MS and judged on every call, so a limit passed inside those seconds still refuses. Throws 503
 * SETTINGS_UNAVAILABLE. Every load of a snapshot that the last check did not confirm is logged with its age and version.
 */
export class SettingsSnapshotReader {
  private readonly memory = new Map<string, { row: SnapshotRow | null; at: number }>();

  constructor(
    private readonly db: SnapshotDb,
    private readonly logger: SnapshotLogger,
    private readonly now: () => number = Date.now,
  ) {}

  async current(companyId: string): Promise<VersionedSettings> {
    const now = this.now();
    let held = this.memory.get(companyId);
    const fresh = held && now - held.at <= SETTINGS_MEMORY_MS;
    if (!fresh) {
      held = { row: await readSnapshot(this.db, companyId), at: now };
      this.memory.set(companyId, held);
    }
    const judgement = judgeSnapshot(held!.row, now);
    if (!judgement.ok) {
      if (!fresh) this.logger.error(`${companyId}: settings refused (${judgement.reason}, version ${judgement.version ?? 'none'}${judgement.verifiedAgeMs === null ? '' : `, confirmed ${hours(judgement.verifiedAgeMs)} ago`})`);
      throw settingsUnavailable(companyId, judgement);
    }
    if (judgement.unverified && !fresh) {
      this.logger.warn(`${companyId}: using settings version ${judgement.value.version}, last confirmed ${hours(judgement.verifiedAgeMs)} ago (compliance not answering)`);
    }
    return judgement.value;
  }

  /** Forgets the memory copy (tests, and after this copy stored a newer version itself). */
  forget(companyId?: string) {
    if (companyId) this.memory.delete(companyId);
    else this.memory.clear();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The minute's refresh and the alerts
// ---------------------------------------------------------------------------------------------------------------

export interface SettingsAlertMessage {
  topic: typeof SYSTEM_EVENTS_TOPIC;
  key: string;
  headers: { eventType: SettingsAlert };
  value: {
    eventType: SettingsAlert;
    service: string;
    state: 'RAISED' | 'RESOLVED';
    companyId: string | null;
    version: number | null;
    verifiedAt: string | null;
    detail: string;
    at: string;
  };
}

export interface RefresherOptions {
  /** The service, as its Kafka client id names it. */
  service: string;
  /** This copy, for the run row (the pod name, or the host). */
  copy: string;
  /** Reads compliance's v_system_settings (SETTINGS_VIEW_SQL) as the reader role. Throws when compliance cannot be read. */
  readView: () => Promise<Record<string, unknown>[]>;
  /** Writes an alert through the service's outbox, inside the transaction given. */
  publish: (tx: any, message: SettingsAlertMessage) => Promise<unknown>;
  logger: SnapshotLogger;
  now?: () => number;
}

const NO_COMPANY = '';

/**
 * The refresh: every copy calls tick() every SETTINGS_TICK_MS; the first to insert the minute's run row does the run, the
 * others find it there and do nothing. A run reads the view once and stores each company, then decides the alerts. A failed
 * read is recorded on the run (outcome FAILED) and the alerts still run, which is how the check-failing and expiry alerts
 * are raised while compliance is away.
 */
export class SettingsRefresher {
  private readonly now: () => number;

  constructor(
    private readonly db: SnapshotTxDb,
    private readonly options: RefresherOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  /** Runs the minute's refresh when this copy wins the gate. Answers whether it ran. */
  async tick(): Promise<boolean> {
    const now = this.now();
    const minute = new Date(Math.floor(now / SETTINGS_REFRESH_EVERY_MS) * SETTINGS_REFRESH_EVERY_MS);
    const won = await this.db.$executeRaw(Prisma.sql`INSERT INTO settings_refresh_runs (minute, "ranBy", "startedAt") VALUES (${minute}, ${this.options.copy.slice(0, 100)}, ${new Date(now)}) ON CONFLICT (minute) DO NOTHING`);
    if (won !== 1) return false;
    let outcome = 'OK';
    try {
      const rows = await this.options.readView();
      for (const row of rows) {
        const stored = await storeSettings(this.db, fromViewRow(row), 'refresh', this.options.logger, new Date(this.now()));
        if (stored === 'INVALID') outcome = 'INVALID';
      }
    } catch (err: any) {
      outcome = 'FAILED';
      this.options.logger.warn(`Settings refresh could not read compliance: ${err?.message ?? err}`);
    }
    await this.db.$executeRaw(Prisma.sql`UPDATE settings_refresh_runs SET "finishedAt" = ${new Date(this.now())}, outcome = ${outcome} WHERE minute = ${minute}`);
    await this.decideAlerts();
    if (minute.getUTCMinutes() === 0) {
      await this.db.$executeRaw(Prisma.sql`DELETE FROM settings_refresh_runs WHERE minute < ${new Date(now - SETTINGS_RUNS_KEPT_MS)}`);
    }
    return true;
  }

  /** Raises and resolves the alerts from what the database holds now. Each change and its event in one transaction. */
  async decideAlerts(): Promise<void> {
    const now = this.now();
    const [last] = await this.db.$queryRaw<{ lastOk: Date | null; firstRun: Date | null }[]>(Prisma.sql`SELECT max("finishedAt") FILTER (WHERE outcome IN ('OK', 'INVALID')) AS "lastOk", min("startedAt") AS "firstRun" FROM settings_refresh_runs LIMIT 1`);
    const since = last?.lastOk ?? last?.firstRun ?? null;
    const failing = since !== null && now - new Date(since).getTime() > SETTINGS_CHECK_ALERT_MS;
    await this.setAlert(SETTINGS_ALERTS.CHECK_FAILING, NO_COMPANY, failing, null, null,
      failing ? `No successful settings check for ${hours(now - new Date(since!).getTime())}` : 'Settings checks succeed again');

    const rows = await this.db.$queryRaw<SnapshotRow[]>(Prisma.sql`SELECT ${SNAPSHOT_COLUMNS} FROM settings_snapshot ORDER BY "companyId" LIMIT 100`);
    for (const row of rows) {
      const age = row.verifiedAt ? now - new Date(row.verifiedAt).getTime() : null;
      const expired = age === null ? row.settings !== null : age > SETTINGS_MAX_AGE_MS;
      const expiring = age !== null && age > SETTINGS_EXPIRY_WARN_MS && !expired;
      const outdated = row.knownVersion > row.version;
      const at = row.verifiedAt ? new Date(row.verifiedAt).toISOString() : null;
      const ageText = age === null ? 'never confirmed' : `confirmed ${hours(age)} ago`;
      await this.setAlert(SETTINGS_ALERTS.EXPIRING, row.companyId, expiring, row.version, at,
        expiring ? `${row.companyId}: settings version ${row.version} ${ageText}; requests are refused at 12 hours` : `${row.companyId}: settings confirmed again`);
      await this.setAlert(SETTINGS_ALERTS.EXPIRED, row.companyId, expired, row.version, at,
        expired ? `${row.companyId}: settings version ${row.version} ${ageText}; requests that need them are refused` : `${row.companyId}: settings confirmed again; requests go ahead`);
      await this.setAlert(SETTINGS_ALERTS.OUTDATED, row.companyId, outdated, row.version, at,
        outdated ? `${row.companyId}: version ${row.knownVersion} announced, version ${row.version} held${row.problem ? `: ${row.problem}` : ''}` : `${row.companyId}: settings version ${row.version} is current`);
    }
  }

  private async setAlert(alert: SettingsAlert, companyId: string, raised: boolean, version: number | null, verifiedAt: string | null, detail: string) {
    await this.db.$transaction(async (tx: SnapshotDb) => {
      const changed = raised
        ? await tx.$executeRaw(Prisma.sql`INSERT INTO settings_alerts (alert, "companyId", "raisedAt", detail) VALUES (${alert}, ${companyId}, ${new Date(this.now())}, ${detail.slice(0, 1000)}) ON CONFLICT DO NOTHING`)
        : await tx.$executeRaw(Prisma.sql`DELETE FROM settings_alerts WHERE alert = ${alert} AND "companyId" = ${companyId}`);
      if (changed !== 1) return;
      const state = raised ? 'RAISED' : 'RESOLVED';
      const at = new Date(this.now()).toISOString();
      (raised ? this.options.logger.error : this.options.logger.log).call(this.options.logger, `${alert} ${state}: ${detail}`);
      await this.options.publish(tx, {
        topic: SYSTEM_EVENTS_TOPIC,
        key: `${alert}:${this.options.service}:${companyId || '-'}:${state}:${at}`,
        headers: { eventType: alert },
        value: { eventType: alert, service: this.options.service, state, companyId: companyId || null, version, verifiedAt, detail, at },
      });
    });
  }
}

/**
 * The consumer's handling of one settings_changed message: stores the event's version (validated, newer only). A message
 * that is not JSON, or of another type, is skipped. Returns what happened, for the log and the tests.
 */
export async function handleSettingsMessage(db: SnapshotDb, raw: string | null, eventType: string | undefined, logger: SnapshotLogger, at: Date = new Date()): Promise<StoreOutcome | 'SKIPPED'> {
  if (!raw) return 'SKIPPED';
  let event: Partial<SettingsChangedEvent>;
  try {
    event = JSON.parse(raw);
  } catch {
    logger.warn(`Skipping a non-JSON message on ${SETTINGS_TOPIC}`);
    return 'SKIPPED';
  }
  if ((eventType ?? event.eventType) !== SETTINGS_CHANGED_EVENT) return 'SKIPPED';
  return storeSettings(db, { version: event.version, settings: (event.settings ?? null) as Record<string, unknown> | null }, 'event', logger, at);
}

/** The same columns for one company: compliance reads it inside the transaction that raised the version. */
export const settingsViewOne = (companyId: string): Prisma.Sql =>
  Prisma.sql`${Prisma.raw(SETTINGS_VIEW_SQL.replace('ORDER BY company_id LIMIT 100', ''))} WHERE company_id = ${companyId} LIMIT 1`;
