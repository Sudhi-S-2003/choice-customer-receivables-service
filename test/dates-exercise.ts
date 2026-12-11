/**
 * P9, the date and time standard (choice-doc plans/DATES-AND-TIME.md section 12): the date module against every case of the shared
 * case file test/fixtures/dates.golden.json (byte-identical in every service and the web), the start-up check of BUSINESS_TIME_ZONE,
 * the same answers whatever the process zone, and a scan of src for the patterns the standard bans (the services have no ESLint).
 * Then receivables' own extras built on the module: voucherInstant, daysOverdue, documentNumberYear, csvInstant, and the zone check of
 * scripts/set-business-zone.js. No database, Redis or Kafka. `npm run test:zones` runs it under the five process zones of section 8.
 *
 *   npx ts-node test/dates-exercise.ts
 */
import * as assert from 'assert';
import { createHash } from 'crypto';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { spawnSync } from 'child_process';
import { HttpException } from '@nestjs/common';
import * as dates from '../src/common/utils/date.util';
import { financialYearOf } from '../src/common/utils/financial-year.util';
import { csvInstant } from '../src/common/utils/csv.util';
import { documentNumberYear } from '../src/common/utils/document-sequence.util';
import { voucherInstant } from '../src/common/utils/tally-bring-in.util';
import { daysOverdue } from '../src/modules/customers/ageing.util';

const results: [string, boolean, string?][] = [];
async function check(name: string, run: () => void | Promise<void>) {
  try {
    await run();
    results.push([name, true]);
  } catch (err: any) {
    results.push([name, false, err?.message ?? String(err)]);
  }
}

const ROOT = process.cwd();
const GOLDEN_PATH = join(ROOT, 'test', 'fixtures', 'dates.golden.json');
const goldenBytes = readFileSync(GOLDEN_PATH);
const golden = JSON.parse(goldenBytes.toString('utf8'));
/** The case file's SHA-256: every copy (each service, the web) must hash to this. */
const GOLDEN_SHA256 = 'f97e786d8f210315b5e278b51272ffb29bbd3a26ba537310c6043b4abd30ac25';
const ZONES = ['UTC', 'Asia/Kolkata', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'];
const iso = (d: Date | undefined | null) => (d ? d.toISOString() : null);

/** A 400 with this error code, as the module answers a malformed date or range. */
function refuses400(run: () => unknown, code: string) {
  try {
    run();
  } catch (err: any) {
    assert.ok(err instanceof HttpException, `expected an HTTP refusal, got ${err?.message}`);
    assert.strictEqual(err.getStatus(), 400);
    assert.strictEqual((err.getResponse() as any).error, code);
    return;
  }
  throw new Error(`expected 400 ${code}`);
}

/** Runs `work` with process.env.TZ set to each zone in turn: Node reads TZ again when it changes. */
function inEachProcessZone(work: (zone: string) => void) {
  const start = process.env.TZ;
  try {
    for (const zone of ZONES) {
      process.env.TZ = zone;
      work(zone);
    }
  } finally {
    if (start === undefined) delete process.env.TZ;
    else process.env.TZ = start;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------
// The scan: patterns the standard bans in service code (section 6), with comments taken out first
// ---------------------------------------------------------------------------------------------------------------------------

const BANNED: { name: string; pattern: RegExp }[] = [
  { name: "an instant's UTC date: toISOString().slice(0, 10)", pattern: /\.toISOString\(\)\s*\.(slice|substring|substr)\(\s*0\s*,\s*10\s*\)/ },
  { name: "an instant's UTC date: toISOString().split('T')", pattern: /\.toISOString\(\)\s*\.split\(\s*['"]T['"]\s*\)/ },
  { name: 'new Date() read as today', pattern: /new Date\(\s*\)\s*\.(get[A-Z]\w*|toLocale\w*|toDateString)\(/ },
  { name: "the machine's zone: a local getter", pattern: /\.get(FullYear|Month|Date|Day|Hours|Minutes|Seconds|Milliseconds)\(\)/ },
  { name: "the machine's zone: getTimezoneOffset", pattern: /getTimezoneOffset\(/ },
  // toLocaleString itself is left alone: amounts and counts use it ('en-IN' grouping). A Date's toLocaleString is not told
  // apart from a number's here; the formats live in the module
  { name: 'a date or time locale format outside the date module', pattern: /\.toLocale(Date|Time)String\(/ },
  { name: 'the old offset setting', pattern: /BUSINESS_TIMEZONE_OFFSET_MINUTES|BUSINESS_TZ_OFFSET|\bOFFSET_MS\b/ },
  { name: 'a fixed +05:30 offset', pattern: /[+-]05:?30\b/ },
  { name: '330 used as an offset', pattern: /\b330\b/ },
  { name: 'IST midnight or noon written in UTC (T18:30, T06:30)', pattern: /T(18|06|6):30/ },
  { name: "new Date('YYYY-MM-DD'): a date parsed as UTC midnight", pattern: /new Date\(\s*(['"`])\d{4}-\d{2}-\d{2}\1\s*\)/ },
  { name: 'Date.parse', pattern: /\bDate\.parse\(/ },
  { name: "'Asia/Kolkata' written outside the date module", pattern: /Asia\/Kolkata/ },
];

/** Where a rule does not apply, and why. Each entry must still match something, or it is removed. Only the module's default. */
const ALLOWED: { file: string; name: string; why: string }[] = [
  { file: 'src/common/utils/financial-year.util.ts', name: "an instant's UTC date: toISOString().slice(0, 10)", why: 'the shared financial-year helper (brief-5), kept identical' },
  { file: 'src/common/utils/financial-year.util.ts', name: '330 used as an offset', why: 'the shared financial-year helper (brief-5), kept identical' },
  { file: 'src/common/utils/date.util.ts', name: "'Asia/Kolkata' written outside the date module", why: 'the default of BUSINESS_TIME_ZONE' },
];

/** The code of a TypeScript file with its comments blanked (line numbers kept). */
function codeOf(text: string): string {
  const noBlocks = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  return noBlocks
    .split('\n')
    .map((line) => line.replace(/(^|[^:'"`\\])\/\/.*$/, '$1'))
    .join('\n');
}

function scanText(text: string): { name: string; line: number; text: string }[] {
  const found: { name: string; line: number; text: string }[] = [];
  codeOf(text)
    .split('\n')
    .forEach((line, i) => {
      for (const rule of BANNED) if (rule.pattern.test(line)) found.push({ name: rule.name, line: i + 1, text: line.trim() });
    });
  return found;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : name.endsWith('.ts') ? [path] : [];
  });
}

async function main() {
  console.log(`Process time zone: ${process.env.TZ ?? '(not set)'}; business zone: ${dates.BUSINESS_ZONE}`);

  await check('the case file is plain JSON with LF line endings, its sections in order, and the bytes every copy must have', () => {
    assert.ok(!goldenBytes.includes(13), 'no carriage return');
    assert.strictEqual(goldenBytes[goldenBytes.length - 1], 10, 'ends with a newline');
    assert.deepStrictEqual(Object.keys(golden), [
      'about', 'version', 'businessDateOf', 'businessToday', 'startOfBusinessDay', 'dayRange', 'dayRangeErrors', 'daysBetween', 'addDays', 'addMonths',
      'weekStart', 'monthStart', 'financialYearOf', 'wallClock', 'formatBusinessDate', 'formatInstant', 'isRealDate', 'parseInstant', 'dbDate', 'timeZones',
    ]);
    assert.strictEqual(golden.version, 1);
    assert.strictEqual(createHash('sha256').update(goldenBytes).digest('hex'), GOLDEN_SHA256, 'the file differs from the shared copy');
  });

  await check('BUSINESS_ZONE is BUSINESS_TIME_ZONE, Asia/Kolkata when unset', () => {
    assert.strictEqual(process.env.BUSINESS_TIME_ZONE ?? 'Asia/Kolkata', 'Asia/Kolkata', 'run the cases with the default zone');
    assert.strictEqual(dates.BUSINESS_ZONE, 'Asia/Kolkata');
  });

  await check('businessDateOf: every instant of the file in UTC, Asia/Kolkata and America/New_York, given as a Date, a string or a Temporal.Instant', () => {
    for (const c of golden.businessDateOf) {
      for (const [zone, date] of Object.entries(c.dates)) {
        assert.strictEqual(dates.businessDateOf(c.instant, zone), date, `${c.instant} in ${zone} (${c.note})`);
        const moment = dates.parseInstant(c.instant);
        assert.strictEqual(dates.businessDateOf(moment, zone), date, `${c.instant} as a Date in ${zone}`);
        assert.strictEqual(dates.businessDateOf(Temporal.Instant.fromEpochMilliseconds(moment.getTime()), zone), date, `${c.instant} as a Temporal.Instant in ${zone}`);
      }
      assert.strictEqual(dates.businessDateOf(c.instant), c.dates['Asia/Kolkata'], `${c.instant} in the business zone`);
    }
  });

  await check('businessToday, startOfBusinessDay and wallClock: every case', () => {
    for (const c of golden.businessToday) assert.strictEqual(dates.businessToday(c.zone, c.now), c.date, `${c.now} in ${c.zone}`);
    for (const c of golden.startOfBusinessDay) assert.strictEqual(dates.startOfBusinessDay(c.date, c.zone).toISOString(), c.instant, `${c.date} in ${c.zone}`);
    for (const c of golden.wallClock) assert.deepStrictEqual(dates.wallClock(c.zone, c.now), { date: c.date, minutes: c.minutes }, `${c.now} in ${c.zone}`);
    // Today now, as one moment shared by the caller
    const now = new Date();
    assert.strictEqual(dates.businessToday(undefined, now), dates.businessDateOf(now));
  });

  await check('dayRange: inclusive dates as a half-open range of instants, a 23- and a 25-hour day, open ends; 400 for a backwards or malformed range', () => {
    for (const c of golden.dayRange) {
      const range = dates.dayRange(c.from ?? undefined, c.to ?? undefined, c.zone);
      assert.deepStrictEqual({ gte: iso(range.gte), lt: iso(range.lt) }, { gte: c.gte, lt: c.lt }, c.note);
      assert.deepStrictEqual(Object.keys(range).sort(), [...(c.gte ? ['gte'] : []), ...(c.lt ? ['lt'] : [])].sort(), `${c.note}: only the ends given`);
    }
    for (const c of golden.dayRangeErrors) refuses400(() => dates.dayRange(c.from ?? undefined, c.to ?? undefined), c.error);
  });

  await check('calendar arithmetic and periods: daysBetween, addDays, addMonths (month ends), weekStart (Monday), monthStart, financialYearOf', () => {
    for (const c of golden.daysBetween) assert.strictEqual(dates.daysBetween(c.from, c.to), c.days, `${c.from} to ${c.to}`);
    for (const c of golden.addDays) assert.strictEqual(dates.addDays(c.date, c.days), c.result, `${c.date} + ${c.days} days`);
    for (const c of golden.addMonths) assert.strictEqual(dates.addMonths(c.date, c.months), c.result, `${c.date} + ${c.months} months`);
    for (const c of golden.weekStart) assert.strictEqual(dates.weekStart(c.date), c.result, `${c.date}: ${c.note}`);
    for (const c of golden.monthStart) assert.strictEqual(dates.monthStart(c.date), c.result, c.date);
    for (const c of golden.financialYearOf) assert.deepStrictEqual(dates.financialYearOf(c.date), { label: c.label, start: c.start, end: c.end }, c.date);
  });

  await check('formats: "22 Nov 2026" and "22 Nov 2026, 3:35 pm", month names from a fixed table (Sep, not the locale data\'s Sept)', () => {
    for (const c of golden.formatBusinessDate) assert.strictEqual(dates.formatBusinessDate(c.date), c.text, c.date);
    for (const c of golden.formatInstant) assert.strictEqual(dates.formatInstant(c.instant, c.zone), c.text, `${c.instant} in ${c.zone}`);
    assert.strictEqual(dates.formatInstant('2026-11-22T10:05:00.000Z'), '22 Nov 2026, 3:35 pm', 'the business zone by default');
  });

  await check('strict parsing: YYYY-MM-DD real dates only; RFC 3339 instants with their offset only; anything else 400 INVALID_DATE', () => {
    for (const s of golden.isRealDate.valid) {
      assert.strictEqual(dates.isRealDate(s), true, s);
      assert.strictEqual(dates.parseBusinessDate(s), s);
    }
    for (const s of golden.isRealDate.invalid) {
      assert.strictEqual(dates.isRealDate(s), false, JSON.stringify(s));
      refuses400(() => dates.parseBusinessDate(s), 'INVALID_DATE');
    }
    for (const bad of [null, undefined, 20261122, new Date()]) assert.strictEqual(dates.isRealDate(bad), false, String(bad));
    for (const c of golden.parseInstant.valid) assert.strictEqual(dates.parseInstant(c.input).toISOString(), c.instant, c.input);
    for (const s of golden.parseInstant.invalid) refuses400(() => dates.parseInstant(s), 'INVALID_DATE');
  });

  await check('the Prisma edge: toDbDate is UTC midnight of the day, fromDbDate reads it back (and takes YYYY-MM-DD text as it is); null stays null', () => {
    for (const c of golden.dbDate) {
      assert.strictEqual(dates.toDbDate(c.date).toISOString(), c.db);
      assert.strictEqual(dates.fromDbDate(new Date(dates.toDbDate(c.date).getTime())), c.date);
      assert.strictEqual(dates.fromDbDate(c.date), c.date);
    }
    assert.strictEqual(dates.fromDbDate(null), null);
    assert.strictEqual(dates.fromDbDate(undefined), null);
  });

  await check('time zones: IANA names only, decided by Temporal; offsets, abbreviations and unknown names refused', () => {
    for (const zone of golden.timeZones.valid) assert.strictEqual(dates.isTimeZone(zone), true, zone);
    for (const zone of golden.timeZones.invalid) assert.strictEqual(dates.isTimeZone(zone), false, JSON.stringify(zone));
    // Why Temporal decides: Intl's list leaves out the business zone's own name and UTC
    // (Intl.supportedValuesOf is ES2022; the services compile for ES2021)
    const listed: string[] = (Intl as any).supportedValuesOf('timeZone');
    assert.ok(!listed.includes('Asia/Kolkata') && listed.includes('Asia/Calcutta'), 'Intl lists CLDR names (Asia/Calcutta)');
  });

  await check('BUSINESS_TIME_ZONE at start-up: an IANA name is taken (spelled as Temporal spells it); an offset, an abbreviation or an unknown name stops the service', () => {
    const startWith = (zone: string | undefined) => {
      const env: NodeJS.ProcessEnv = { ...process.env, TS_NODE_TRANSPILE_ONLY: 'true' };
      if (zone === undefined) delete env.BUSINESS_TIME_ZONE;
      else env.BUSINESS_TIME_ZONE = zone;
      return spawnSync(process.execPath, ['-r', 'ts-node/register', '-e', "console.log(require('./src/common/utils/date.util').BUSINESS_ZONE)"], { cwd: ROOT, env, encoding: 'utf8' });
    };
    for (const [zone, expected] of [[undefined, 'Asia/Kolkata'], ['', 'Asia/Kolkata'], ['America/New_York', 'America/New_York'], ['asia/kolkata', 'Asia/Kolkata'], ['UTC', 'UTC']] as const) {
      const run = startWith(zone);
      assert.strictEqual(run.status, 0, `${zone}: ${run.stderr}`);
      assert.strictEqual(run.stdout.trim(), expected, String(zone));
    }
    for (const zone of ['IST', '+05:30', '330', 'Nowhere/City']) {
      const run = startWith(zone);
      assert.notStrictEqual(run.status, 0, `${zone} must not start`);
      assert.match(run.stderr, new RegExp(`BUSINESS_TIME_ZONE "${zone.replace('+', '\\+')}" is not an IANA time zone name such as Asia/Kolkata: the service does not start`));
    }
  });

  await check('the same answers in every process zone: the module never reads the machine\'s zone', () => {
    const answers = () =>
      JSON.stringify([
        golden.businessDateOf.map((c: any) => dates.businessDateOf(c.instant, 'Asia/Kolkata')),
        golden.startOfBusinessDay.map((c: any) => dates.startOfBusinessDay(c.date, c.zone).toISOString()),
        golden.formatInstant.map((c: any) => dates.formatInstant(c.instant, c.zone)),
        golden.wallClock.map((c: any) => dates.wallClock(c.zone, c.now)),
        dates.toDbDate('2026-11-22').toISOString(),
        dates.fromDbDate(new Date(Date.UTC(2026, 10, 22))),
      ]);
    const first = answers();
    inEachProcessZone((zone) => assert.strictEqual(answers(), first, zone));
  });

  await check('receivables\' own extras on the module: voucherInstant is 12:00 in the business zone, a daylight-saving day included; a real date only', () => {
    const now = new Date('2026-11-09T10:00:00.000Z');
    assert.strictEqual(voucherInstant('2026-11-09', now), now, 'today keeps the current time');
    assert.strictEqual(voucherInstant('2026-11-01', now).toISOString(), '2026-11-01T06:30:00.000Z', '12:00 IST');
    assert.strictEqual(voucherInstant('2026-12-01', now).toISOString(), '2026-12-01T06:30:00.000Z', 'a later date too');
    assert.strictEqual(voucherInstant('2026-03-08', now, 'America/New_York').toISOString(), '2026-03-08T16:00:00.000Z', '12:00 EDT on the spring-forward day');
    assert.strictEqual(voucherInstant('2026-11-01', now, 'America/New_York').toISOString(), '2026-11-01T17:00:00.000Z', '12:00 EST on the fall-back day');
    assert.strictEqual(voucherInstant('2026-03-07', now, 'America/New_York').toISOString(), '2026-03-07T17:00:00.000Z', '12:00 EST the day before');
    // Today in the zone, not in UTC: 00:30 IST on 10 Nov is still 9 Nov in UTC
    const justAfterMidnight = new Date('2026-11-09T19:00:00.000Z');
    assert.strictEqual(voucherInstant('2026-11-10', justAfterMidnight), justAfterMidnight, 'today in the business zone keeps the current time');
    assert.strictEqual(voucherInstant('2026-11-09', justAfterMidnight).toISOString(), '2026-11-09T06:30:00.000Z', 'yesterday in the business zone is its noon');
    for (const bad of ['2026-02-30', '2026-11-9', '09/11/2026']) refuses400(() => voucherInstant(bad, now), 'INVALID_DATE');
    inEachProcessZone((zone) => assert.strictEqual(voucherInstant('2026-11-01', now).toISOString(), '2026-11-01T06:30:00.000Z', zone));
  });

  await check('receivables\' own extras: daysOverdue counts calendar days past the due date to today in the business zone, at the IST midnight', () => {
    const late = new Date('2026-11-22T18:29:59.999Z'); // 23:59:59.999 IST on 22 Nov
    const midnight = new Date('2026-11-22T18:30:00.000Z'); // 00:00 IST on 23 Nov
    assert.strictEqual(daysOverdue(dates.toDbDate('2026-11-22'), late), 0, 'due today is not overdue');
    assert.strictEqual(daysOverdue(dates.toDbDate('2026-11-22'), midnight), 1, 'from the IST midnight it is one day overdue');
    assert.strictEqual(daysOverdue('2026-11-20', late), 2, 'a YYYY-MM-DD due date');
    assert.strictEqual(daysOverdue('2026-11-30', late), 0, 'not yet due is 0, never negative');
    assert.strictEqual(daysOverdue('2026-02-28', new Date('2026-03-31T12:00:00.000Z')), 31, 'calendar days across a month end');
    assert.strictEqual(daysOverdue('2028-02-28', new Date('2028-03-01T12:00:00.000Z')), 2, 'across the leap day');
    assert.strictEqual(daysOverdue('2026-11-22', midnight, 'UTC'), 0, 'in UTC that moment is still 22 Nov');
    inEachProcessZone((zone) => assert.strictEqual(daysOverdue('2026-11-21', late), 1, zone));
  });

  await check('receivables\' own extras: documentNumberYear is the business date\'s financial year as numbers write it (26-27), turning at the IST midnight of 1 April', () => {
    assert.strictEqual(documentNumberYear(new Date('2026-11-22T10:05:00.000Z')), '26-27');
    assert.strictEqual(documentNumberYear(new Date('2027-03-31T18:29:59.999Z')), '26-27', '23:59 IST on 31 March');
    assert.strictEqual(documentNumberYear(new Date('2027-03-31T18:30:00.000Z')), '27-28', '00:00 IST on 1 April');
    assert.strictEqual(documentNumberYear(new Date('2027-03-31T18:30:00.000Z'), 'UTC'), '26-27', 'still 31 March in UTC');
    assert.strictEqual(documentNumberYear(new Date('2099-06-01T00:00:00.000Z')), '99-00', 'the century turns');
    inEachProcessZone((zone) => assert.strictEqual(documentNumberYear(new Date('2027-03-31T18:30:00.000Z')), '27-28', zone));
  });

  await check('CSV instants: the business zone\'s clock with its offset, "2026-11-22 15:35:00 +05:30"; another zone with its own (and daylight-saving) offset', () => {
    assert.strictEqual(csvInstant(new Date('2026-11-22T10:05:00.000Z')), '2026-11-22 15:35:00 +05:30');
    assert.strictEqual(csvInstant('2026-11-22T10:05:00.000Z'), '2026-11-22 15:35:00 +05:30', 'an RFC 3339 string');
    assert.strictEqual(csvInstant(Temporal.Instant.fromEpochMilliseconds(Date.UTC(2026, 10, 22, 10, 5))), '2026-11-22 15:35:00 +05:30', 'a Temporal.Instant');
    assert.strictEqual(csvInstant(new Date('2026-11-22T18:30:00.000Z')), '2026-11-23 00:00:00 +05:30', 'the IST midnight starts the next day');
    assert.strictEqual(csvInstant(new Date('2026-11-01T06:30:00.000Z'), 'America/New_York'), '2026-11-01 01:30:00 -05:00', 'the second 01:30 of the fall-back day');
    assert.strictEqual(csvInstant(new Date('2026-11-01T05:30:00.000Z'), 'America/New_York'), '2026-11-01 01:30:00 -04:00', 'the first 01:30, still daylight time');
    assert.strictEqual(csvInstant(new Date('2026-11-22T10:05:00.000Z'), 'UTC'), '2026-11-22 10:05:00 +00:00');
    inEachProcessZone((zone) => assert.strictEqual(csvInstant(new Date('2026-11-22T10:05:09.000Z')), '2026-11-22 15:35:09 +05:30', zone));
    refuses400(() => csvInstant('2026-11-22 10:05:00'), 'INVALID_DATE');
  });

  await check('scripts/set-business-zone.js refuses anything but an IANA name, before it connects (exit 1, nothing written)', () => {
    const run = (zone: string) => {
      const env: NodeJS.ProcessEnv = { ...process.env, BUSINESS_TIME_ZONE: zone };
      // No database at all: a refused zone must stop it before the connection is even looked up
      delete env.CUSTOMER_DATABASE_URL;
      delete env.CUSTOMER_DATABASE_DIRECT_URL;
      return spawnSync(process.execPath, ['scripts/set-business-zone.js'], { cwd: ROOT, env, encoding: 'utf8' });
    };
    for (const zone of ['IST', '+05:30', '330', 'GMT', 'Nowhere/City', '05:30']) {
      const r = run(zone);
      assert.strictEqual(r.status, 1, `${zone} must be refused`);
      assert.match(r.stderr, new RegExp(`BUSINESS_TIME_ZONE "${zone.replace('+', '\\+')}" is not an IANA time zone name such as Asia/Kolkata: nothing was written`), zone);
    }
    // An IANA name passes the check and goes on to look for the owner connection, which is not set here
    for (const zone of ['Asia/Kolkata', 'UTC', 'america/new_york']) {
      const r = run(zone);
      assert.strictEqual(r.status, 1, zone);
      assert.match(r.stderr, /CUSTOMER_DATABASE_DIRECT_URL or CUSTOMER_DATABASE_URL is not set/, zone);
    }
    // The SQL it writes, and its default: the module's
    const script = readFileSync(join(ROOT, 'scripts', 'set-business-zone.js'), 'utf8');
    assert.match(script, /CREATE OR REPLACE FUNCTION business_time_zone\(\) RETURNS text LANGUAGE sql STABLE PARALLEL SAFE AS \$zone\$ SELECT \$\{client\.escapeLiteral\(zone\)\}::text \$zone\$/);
    assert.match(script, /process\.env\.BUSINESS_TIME_ZONE \|\| 'Asia\/Kolkata'/);
    assert.ok(script.includes(String.raw`if (!/^[A-Za-z0-9_+\-/]+$/.test(zone)) fail(`), 'the character guard before the name goes into the body');
  });

  await check('the scan: no banned date pattern in src, apart from the listed exceptions, each still needed', () => {
    // The scanner catches what it must, and leaves comments and plain instants alone
    const caught = (snippet: string) => scanText(snippet).map((f) => f.name);
    for (const [snippet, rule] of [
      ['const d = at.toISOString().slice(0, 10);', BANNED[0].name],
      ["const d = at.toISOString().split('T')[0];", BANNED[1].name],
      ['const y = new Date().getFullYear();', BANNED[2].name],
      ['const h = when.getHours();', BANNED[3].name],
      ['const o = new Date().getTimezoneOffset();', BANNED[4].name],
      ["const s = when.toLocaleDateString('en-IN');", BANNED[5].name],
      ['const m = Number(process.env.BUSINESS_TIMEZONE_OFFSET_MINUTES);', BANNED[6].name],
      ["const at = `${d}T00:00:00+05:30`;", BANNED[7].name],
      ['const ms = 330 * 60 * 1000;', BANNED[8].name],
      ["const noon = `${d}T06:30:00.000Z`;", BANNED[9].name],
      ["const d = new Date('2026-11-22');", BANNED[10].name],
      ["const t = Date.parse(s);", BANNED[11].name],
      ["const z = 'Asia/Kolkata';", BANNED[12].name],
    ] as const) {
      assert.ok(caught(snippet).includes(rule), `${snippet} -> ${rule}`);
    }
    assert.deepStrictEqual(caught('// toISOString().slice(0, 10) in a comment\nconst at = new Date(); /* T06:30 */ const url = "https://x.example/a";'), []);
    assert.deepStrictEqual(caught('createdAt: new Date().toISOString(),'), [], 'an instant is fine');

    const findings = sourceFiles(join(ROOT, 'src')).flatMap((path) => {
      const file = relative(ROOT, path).replace(/\\/g, '/');
      return scanText(readFileSync(path, 'utf8')).map((f) => ({ file, ...f }));
    });
    const allowed = (f: { file: string; name: string }) => ALLOWED.some((a) => a.file === f.file && a.name === f.name);
    const banned = findings.filter((f) => !allowed(f));
    assert.deepStrictEqual(banned.map((f) => `${f.file}:${f.line} ${f.name}: ${f.text}`), []);
    for (const a of ALLOWED) assert.ok(findings.some((f) => f.file === a.file && f.name === a.name), `the exception for ${a.file} (${a.name}) is no longer needed: remove it`);
  });

  await check('0.2.0 step 5-2: financialYearOf (financial-year.util.ts) gives the start year: 31 Mar, 1 Apr, a date value and 00:10 IST on 1 Apr', () => {
    assert.strictEqual(financialYearOf('2027-03-31'), 2026, '31 March: the old year');
    assert.strictEqual(financialYearOf('2027-04-01'), 2027, '1 April: the new year');
    // A `date` column's value as Prisma gives it (midnight UTC of its day): its calendar day
    assert.strictEqual(financialYearOf(dates.toDbDate('2027-03-31')), 2026, 'a date value of 31 March');
    assert.strictEqual(financialYearOf(dates.toDbDate('2027-04-01')), 2027, 'a date value of 1 April');
    // A timestamp: its India calendar day. 00:10 IST on 1 April is 18:40 UTC on 31 March
    assert.strictEqual(financialYearOf(new Date(Date.UTC(2027, 2, 31, 18, 40))), 2027, '00:10 IST on 1 April');
    assert.strictEqual(financialYearOf(new Date(Date.UTC(2027, 2, 31, 18, 20))), 2026, '23:50 IST on 31 March');
    assert.strictEqual(financialYearOf('2027-03-31T18:40:00.000Z'), 2027, 'an RFC 3339 instant');
    assert.throws(() => financialYearOf('not a date'), /not a date/);
  });

  for (const [name, ok, detail] of results) console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `\n      ${detail}` : ''}`);
  const passed = results.filter(([, ok]) => ok).length;
  console.log(`\n${passed} of ${results.length} checks passed`);
  process.exitCode = passed === results.length ? 0 : 1;
}

void main();
