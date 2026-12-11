/**
 * Company settings as last known good (0.2.0 D2-47): the same test in every service that keeps the snapshot, against a
 * throwaway PostgreSQL (SETTINGS_TEST_DATABASE_URL, the service's init applied). Compliance is a function here: up with
 * a view row, or down. A clock is passed in, so 12 hours pass in a moment. Small: one or two companies, a handful of rows.
 *   SETTINGS_TEST_DATABASE_URL=postgresql://... npm run test:settings-snapshot-db
 */
import * as assert from 'assert';
import { PrismaClient } from '@prisma/client';
import {
  SETTINGS_ALERTS,
  SETTINGS_CHANGED_EVENT,
  SETTINGS_MAX_AGE_MS,
  SettingsAlertMessage,
  SettingsRefresher,
  SettingsSnapshotReader,
  handleSettingsMessage,
  settingsChangedMessage,
  validateSettings,
} from '../src/common/settings/settings-snapshot';

const url = process.env.SETTINGS_TEST_DATABASE_URL;
if (!url) {
  console.error('SETTINGS_TEST_DATABASE_URL is not set');
  process.exit(1);
}

const results: { name: string; ok: boolean }[] = [];
async function check(name: string, run: () => Promise<void>) {
  try {
    await run();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (err: any) {
    results.push({ name, ok: false });
    console.log(`FAIL  ${name}\n      ${err?.stack ?? err}`);
  }
}

const quiet = { log: () => undefined, warn: () => undefined, error: () => undefined };
const MIN = 60_000;
const HOUR = 60 * MIN;

/** A row of compliance's v_system_settings. */
const viewRow = (company: string, version: number, over: Record<string, unknown> = {}) => ({
  company_id: company, company_name: 'Test company', company_phone: '0000000000', company_state_code: '32', business_time_zone: 'Asia/Kolkata',
  credit_warn_pct: '80.00', overdue_grace_days: 30, eway_threshold: '50000.00', near_expiry_days: 30, rate_alert_pct: 10, change_float: '4000.00',
  po_approval_limit: '50000.00', credit_note_limit: '5000.00', petty_cash_limit: '2000.00', office_cash_ledger: 'CASH IN HAND - OFFICE',
  md_cash_ledger: 'CASH TAKEN BY MD', settings_version: version, ...over,
});
const codeOf = (e: any) => e?.response?.error ?? e?.getResponse?.()?.error;
const reasonOf = (e: any) => (e?.getResponse?.() ?? e?.response)?.details?.reason;

async function main() {
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const clean = async () => {
    await prisma.$executeRawUnsafe('DELETE FROM settings_snapshot');
    await prisma.$executeRawUnsafe('DELETE FROM settings_refresh_runs');
    await prisma.$executeRawUnsafe('DELETE FROM settings_alerts');
  };

  /** One copy of the service: its clock, compliance as it sees it, and the alerts it sent. */
  const world = (start = Date.UTC(2026, 11, 2, 4, 0, 0)) => {
    const w = {
      now: start,
      compliance: [viewRow('CTL', 1)] as Record<string, unknown>[] | null,
      reads: 0,
      alerts: [] as SettingsAlertMessage[],
      copy: (name: string, db: PrismaClient = prisma) => ({
        refresher: new SettingsRefresher(db as any, {
          service: 'test-service',
          copy: name,
          readView: async () => {
            w.reads++;
            if (!w.compliance) throw new Error('compliance is down');
            return w.compliance;
          },
          publish: async (_tx, message) => w.alerts.push(message),
          logger: quiet,
          now: () => w.now,
        }),
        reader: new SettingsSnapshotReader(db as any, quiet, () => w.now),
      }),
      /** Moves the clock and lets one copy run each minute passed, as the copies' ticks would. */
      async pass(ms: number, refresher: SettingsRefresher) {
        const end = w.now + ms;
        while (w.now < end) {
          w.now = Math.min(end, w.now + MIN);
          await refresher.tick();
        }
      },
    };
    return w;
  };
  const raised = (w: { alerts: SettingsAlertMessage[] }, alert: string, state: 'RAISED' | 'RESOLVED') => w.alerts.filter((a) => a.value.eventType === alert && a.value.state === state).length;

  try {
    await check('the validator: required keys, a real GST state, percents and days in range, ledger names present', async () => {
      function settingsOf(over: Record<string, unknown>) {
        const row = viewRow('CTL', 1, over);
        return { companyId: row.company_id, companyName: row.company_name, companyPhone: row.company_phone, companyStateCode: row.company_state_code, businessTimeZone: row.business_time_zone, creditWarnPct: row.credit_warn_pct, overdueGraceDays: row.overdue_grace_days, ewayThreshold: row.eway_threshold, nearExpiryDays: row.near_expiry_days, rateAlertPct: row.rate_alert_pct, changeFloat: row.change_float, poApprovalLimit: row.po_approval_limit, creditNoteLimit: row.credit_note_limit, pettyCashLimit: row.petty_cash_limit, officeCashLedger: row.office_cash_ledger, mdCashLedger: row.md_cash_ledger };
      }
      assert.strictEqual(validateSettings({ version: 1, settings: settingsOf({}) }).ok, true);
      for (const [over, why] of [
        [{ company_state_code: '99' }, 'not a GST state'],
        [{ company_state_code: '25' }, 'a merged state code'],
        [{ credit_warn_pct: '101' }, 'a percent above 100'],
        [{ overdue_grace_days: 366 }, 'days above a year'],
        [{ office_cash_ledger: '  ' }, 'an empty ledger name'],
        [{ business_time_zone: 'Mars/Base' }, 'no such time zone'],
        [{ change_float: '12.345' }, 'three decimals'],
      ] as [Record<string, unknown>, string][]) {
        assert.strictEqual(validateSettings({ version: 1, settings: settingsOf(over) }).ok, false, why);
      }
      assert.strictEqual(validateSettings({ version: 0, settings: settingsOf({}) }).ok, false, 'version 0');
    });

    await check('compliance down with a fresh snapshot: requests go ahead on the stored version, with its age logged', async () => {
      await clean();
      const w = world();
      const { refresher, reader } = w.copy('a');
      assert.strictEqual(await refresher.tick(), true);
      assert.strictEqual((await reader.current('CTL')).version, 1);
      w.compliance = null;
      const warned: string[] = [];
      const watching = new SettingsSnapshotReader(prisma as any, { ...quiet, warn: (m: string) => warned.push(m) }, () => w.now);
      await w.pass(10 * MIN, refresher);
      const used = await watching.current('CTL');
      assert.strictEqual(used.version, 1);
      assert.strictEqual(used.settings.creditWarnPct, 80);
      assert.match(warned.join('\n'), /version 1, last confirmed 10 minutes ago/);
    });

    await check('a settings change by event is used at once; an older event changes nothing; a change by the refresh too', async () => {
      await clean();
      const w = world();
      const { refresher, reader } = w.copy('a');
      await refresher.tick();
      const v2 = validateSettings({ version: 2, settings: { ...(await reader.current('CTL')).settings, creditWarnPct: 70 } as any });
      assert.ok(v2.ok);
      const message = settingsChangedMessage(v2.value, new Date(w.now));
      assert.strictEqual(message.headers.eventType, SETTINGS_CHANGED_EVENT);
      assert.strictEqual(await handleSettingsMessage(prisma, JSON.stringify(message.value), message.headers.eventType, quiet, new Date(w.now)), 'STORED');
      reader.forget();
      assert.deepStrictEqual([(await reader.current('CTL')).version, (await reader.current('CTL')).settings.creditWarnPct], [2, 70]);
      const old = validateSettings({ version: 1, settings: { ...v2.value.settings, creditWarnPct: 90 } as any });
      assert.ok(old.ok);
      assert.strictEqual(await handleSettingsMessage(prisma, JSON.stringify(settingsChangedMessage(old.value, new Date(w.now)).value), SETTINGS_CHANGED_EVENT, quiet), 'OLDER');
      w.compliance = [viewRow('CTL', 3, { credit_warn_pct: '75.50' })];
      await w.pass(MIN, refresher);
      reader.forget();
      assert.deepStrictEqual([(await reader.current('CTL')).version, (await reader.current('CTL')).settings.creditWarnPct], [3, 75.5]);
    });

    await check('12 hours without a check: refused with 503 SETTINGS_UNAVAILABLE; at 11 hours the expiry-near alert, at 12 the expired one', async () => {
      await clean();
      const w = world();
      const { refresher, reader } = w.copy('a');
      await refresher.tick();
      w.compliance = null;
      await w.pass(11 * HOUR + MIN, refresher);
      assert.strictEqual(raised(w, SETTINGS_ALERTS.EXPIRING, 'RAISED'), 1);
      assert.strictEqual(raised(w, SETTINGS_ALERTS.EXPIRED, 'RAISED'), 0);
      assert.strictEqual((await reader.current('CTL')).version, 1, 'still used before 12 hours');
      await w.pass(SETTINGS_MAX_AGE_MS - 11 * HOUR, refresher);
      reader.forget();
      await assert.rejects(reader.current('CTL'), (e: any) => codeOf(e) === 'SETTINGS_UNAVAILABLE' && reasonOf(e) === 'EXPIRED' && e.getStatus() === 503);
      assert.strictEqual(raised(w, SETTINGS_ALERTS.EXPIRED, 'RAISED'), 1);
      assert.strictEqual(raised(w, SETTINGS_ALERTS.CHECK_FAILING, 'RAISED'), 1, 'raised once, not every minute');
    });

    await check('a restart: the snapshot survives in the database, and a new copy with no memory uses it', async () => {
      await clean();
      const w = world();
      await w.copy('a').refresher.tick();
      w.compliance = null;
      const restarted = new PrismaClient({ datasources: { db: { url } } });
      try {
        const { reader } = w.copy('after-restart', restarted);
        assert.strictEqual((await reader.current('CTL')).version, 1);
      } finally {
        await restarted.$disconnect();
      }
    });

    await check('8 copies at once: one refresh in the minute, one read of compliance, every copy on the same version', async () => {
      await clean();
      const w = world();
      w.compliance = [viewRow('CTL', 4), viewRow('FS', 2)];
      const copies = Array.from({ length: 8 }, (_, i) => w.copy(`copy-${i}`));
      const ran = await Promise.all(copies.map((c) => c.refresher.tick()));
      assert.strictEqual(ran.filter(Boolean).length, 1);
      assert.strictEqual(w.reads, 1);
      const runs = await prisma.$queryRawUnsafe<{ n: number }[]>('SELECT count(*)::int AS n FROM settings_refresh_runs');
      assert.strictEqual(runs[0].n, 1);
      const versions = await Promise.all(copies.map(async (c) => [(await c.reader.current('CTL')).version, (await c.reader.current('FS')).version].join()));
      assert.deepStrictEqual([...new Set(versions)], ['4,2']);
      w.now += MIN;
      assert.strictEqual((await Promise.all(copies.map((c) => c.refresher.tick()))).filter(Boolean).length, 1, 'the next minute: again one');
    });

    await check('two copies in one minute: the one that wins the gate fails; the other does not run that minute; the next minute retries and stores', async () => {
      await clean();
      const w = world();
      const a = w.copy('a');
      const b = w.copy('b');
      w.compliance = null;
      assert.strictEqual(await a.refresher.tick(), true, 'a wins the minute');
      assert.strictEqual(await b.refresher.tick(), false, 'b finds the minute taken');
      assert.strictEqual(w.reads, 1);
      const [failed] = await prisma.$queryRawUnsafe<{ outcome: string }[]>('SELECT outcome FROM settings_refresh_runs');
      assert.strictEqual(failed.outcome, 'FAILED');
      await assert.rejects(b.reader.current('CTL'), (e: any) => reasonOf(e) === 'MISSING');
      w.compliance = [viewRow('CTL', 2)];
      w.now += MIN;
      assert.strictEqual(await b.refresher.tick(), true, 'the next minute: b retries');
      b.reader.forget();
      assert.strictEqual((await b.reader.current('CTL')).version, 2);
      const runs = await prisma.$queryRawUnsafe<{ outcome: string }[]>('SELECT outcome FROM settings_refresh_runs ORDER BY minute');
      assert.deepStrictEqual(runs.map((r) => r.outcome), ['FAILED', 'OK']);
    });

    await check('recovery: 15 minutes without a check raise one alert; the next good check resolves it and confirms the snapshot', async () => {
      await clean();
      const w = world();
      const { refresher, reader } = w.copy('a');
      await refresher.tick();
      w.compliance = null;
      await w.pass(14 * MIN, refresher);
      assert.strictEqual(raised(w, SETTINGS_ALERTS.CHECK_FAILING, 'RAISED'), 0, 'not before 15 minutes');
      await w.pass(2 * MIN, refresher);
      assert.strictEqual(raised(w, SETTINGS_ALERTS.CHECK_FAILING, 'RAISED'), 1);
      w.compliance = [viewRow('CTL', 1)];
      await w.pass(MIN, refresher);
      assert.strictEqual(raised(w, SETTINGS_ALERTS.CHECK_FAILING, 'RESOLVED'), 1);
      const row = await prisma.$queryRawUnsafe<{ verifiedAt: Date }[]>(`SELECT "verifiedAt" FROM settings_snapshot WHERE "companyId" = 'CTL'`);
      assert.strictEqual(row[0].verifiedAt.getTime(), w.now, 'verified again now');
      assert.strictEqual((await reader.current('CTL')).version, 1);
      const alert = w.alerts.find((a) => a.value.state === 'RESOLVED')!;
      assert.strictEqual(alert.topic, 'system-job-events');
    });

    await check('an invalid read is never stored: the old values stay, the snapshot is known outdated and refused, then a valid version clears it', async () => {
      await clean();
      const w = world();
      const { refresher, reader } = w.copy('a');
      await refresher.tick();
      w.compliance = [viewRow('CTL', 2, { company_state_code: '99' })];
      await w.pass(MIN, refresher);
      const held = await prisma.$queryRawUnsafe<{ version: number; knownVersion: number; state: string }[]>(
        `SELECT version, "knownVersion", settings->>'companyStateCode' AS state FROM settings_snapshot WHERE "companyId" = 'CTL'`,
      );
      assert.deepStrictEqual([held[0].version, held[0].knownVersion, held[0].state], [1, 2, '32']);
      reader.forget();
      await assert.rejects(reader.current('CTL'), (e: any) => codeOf(e) === 'SETTINGS_UNAVAILABLE' && reasonOf(e) === 'OUTDATED');
      assert.strictEqual(raised(w, SETTINGS_ALERTS.OUTDATED, 'RAISED'), 1);
      w.compliance = [viewRow('CTL', 3)];
      await w.pass(MIN, refresher);
      reader.forget();
      assert.strictEqual((await reader.current('CTL')).version, 3);
      assert.strictEqual(raised(w, SETTINGS_ALERTS.OUTDATED, 'RESOLVED'), 1);
    });

    await check('known outdated by event: a newer version announced but invalid refuses until it is stored; no snapshot at all is refused too', async () => {
      await clean();
      const w = world();
      const { refresher, reader } = w.copy('a');
      await assert.rejects(reader.current('CTL'), (e: any) => reasonOf(e) === 'MISSING');
      await refresher.tick();
      const bad = { eventType: SETTINGS_CHANGED_EVENT, companyId: 'CTL', version: 5, settings: { companyId: 'CTL', companyStateCode: '32' } };
      assert.strictEqual(await handleSettingsMessage(prisma, JSON.stringify(bad), SETTINGS_CHANGED_EVENT, quiet, new Date(w.now)), 'INVALID');
      reader.forget();
      await assert.rejects(reader.current('CTL'), (e: any) => reasonOf(e) === 'OUTDATED');
      w.compliance = [viewRow('CTL', 5)];
      await w.pass(MIN, refresher);
      reader.forget();
      assert.strictEqual((await reader.current('CTL')).version, 5);
    });
  } finally {
    await clean().catch(() => undefined);
    await prisma.$disconnect();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
