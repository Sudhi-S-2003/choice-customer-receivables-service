import { BadRequestException, Injectable, Logger, UnprocessableEntityException } from '@nestjs/common';
import { CollectionOwner, Customer, Prisma } from '@prisma/client';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { inChunks } from '../../common/dto/bounded-list';
import { buildPaginatedResponse, PaginationQueryDto } from '../../common/dto/pagination.dto';
import { parseCsv, toCsv } from '../../common/utils/csv.util';
import { nameKeyOf, tallyGroupKeyOf } from '../../common/utils/name-key.util';
import { countOf, plural } from '../../common/utils/plural.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CASH_CUSTOMER_TERMS, CUSTOMER_AUDIT_ACTIONS, ERROR_CODES, UNASSIGNED_GROUP } from '../../common/constants/business.constants';
import { holdsPermission, PERMISSIONS } from '../../common/constants/permissions.constant';
import {
  changesOf,
  CODE_PATTERN,
  CREDIT_TERMS_FIELDS,
  csvRowOf,
  CUSTOMER_CSV_COLUMNS,
  CustomerCsvColumn,
  CustomerFields,
  changedColumns,
  describeChanges,
  describeValues,
  FieldChange,
  fieldsOf,
  groupStep,
  gstinMatchesState,
  LevelName,
  readActiveCell,
  readCustomerRow,
  TEXT_PATTERN,
} from './customer-master.rules';
import { termsChanges } from './credit-terms.rules';
import { CustomersService } from './customers.service';
import { insertOwner, lockOwnerForAssignment, lockOwners } from './owners.service';
import { requestPrices } from './customer-price-work';

/** The reason a CSV row's change of state is kept with (P6 M3). */
const CSV_REASON = 'CSV';

/** A book has a few dozen collection owners. */
const MAX_OWNERS = 1_000;
const MIN_OWNER_NAME = 2;
const MAX_OWNER_NAME = 80;

const MAX_IMPORT_ROWS = 10_000;
const MAX_EXPORTED = 50_000; // Customers of one book in one file
const EXPORT_BATCH = 1_000;
const WRITE_TIMEOUT_MS = 120_000;
const WRITE_MAX_WAIT_MS = 10_000;
/**
 * A file that touched this many customers has the table's statistics refreshed at once (refreshStatistics). Until they know a
 * book, a page of it can be planned as if the book were a handful of rows, and all of its customers are read for one page: below
 * a thousand that is a page or two more, and autoanalyze follows within minutes; a full file is ten thousand rows a page.
 */
export const ANALYZE_FROM_ROWS = 1_000;

export interface CustomerImportRow {
  line: number;
  ok: boolean;
  error: string | null;
  code: string;
  name: string;
  action: 'NEW' | 'UPDATE' | 'UNCHANGED' | null;
  changes: string | null;
}

interface May {
  terms: boolean;
  level: boolean;
  assign: boolean;
  addOwner: boolean;
}

interface ReadFile {
  rows: CustomerImportRow[];
  // group: the key (tallyGroupKeyOf) of the Tally group the row gives the customer, null when it gives none
  creates: { line: number; code: string; fields: CustomerFields; active: boolean; group: string | null }[];
  updates: { line: number; customer: Customer; fields: CustomerFields; changes: FieldChange[]; activeTo: boolean | null; group: string | null }[];
  /** The groups the file gives a customer, by key: the book's owner of each, or the group's name when its owner is still to be added. */
  groups: Map<string, CollectionOwner | string>;
  unchanged: number;
  invalid: number;
}

/**
 * Customers by CSV (customer:manage), per book: export the book's customers, edit, and import them again after a preview.
 * A row's code names the customer: a known code changes it (a blank cell keeps the value), a new code adds one. The same
 * rules and audit lines as the page (customers.service.ts): a valid GSTIN from the customer's state, credit terms on their
 * own audit line. Channel and outstanding are not in the file: they move through their own screens. tally_group says where Tally
 * holds the ledger already (the first load of a book): the customer gets that group's owner, added when the book has none, and nothing
 * is sent to Tally (groupStep). A row that would
 * change a customer's credit limit or credit days is refused for anyone without customer:credit_terms_manage (D-C2); a cell
 * left as exported is no change. A new customer with blank credit cells is a cash customer (limit 0, 0 days); giving one credit
 * needs the same permission. The file has no credit cycle column: the cycle is set on the customer's page or terms route only.
 * Its channel is Institutional, as a new customer's is on the form (P6 D-M2). The active column (P6 M3) deactivates and reactivates
 * a customer, audited with the reason "CSV"; sister_company is shown and never set here.
 */
@Injectable()
export class CustomerImportService {
  private readonly logger = new Logger(CustomerImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly customers: CustomersService,
  ) {}

  /** This book's customers by code, as a CSV to edit and import again, inactive ones and the sister company's ledger included (the
   * sister's row imports unchanged, and is refused if anything in it changed). The sample leaves the sister's ledger out. */
  async exportCsv(companyId: string) {
    // Counted no further than one file holds
    const count = await this.prisma.customer.count({ where: { companyId }, orderBy: [{ code: 'asc' }], take: MAX_EXPORTED + 1 });
    if (count > MAX_EXPORTED) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.RANGE_TOO_LARGE, message: `The book has more than ${MAX_EXPORTED} customers, which is more than one file holds.` });
    }
    const rows: (string | number)[][] = [];
    let after: string | null = null;
    for (;;) {
      const batch: Customer[] = await this.prisma.customer.findMany({
        where: { companyId, ...(after ? { code: { gt: after } } : {}) },
        orderBy: { code: 'asc' },
        take: EXPORT_BATCH,
      });
      rows.push(...batch.map((c) => csvRowOf(c.code, fieldsOf(c), c).map((v) => v ?? '')));
      if (batch.length < EXPORT_BATCH) break;
      after = batch[batch.length - 1].code;
    }
    return { fileName: `customers_${companyId}.csv`, csv: toCsv([...CUSTOMER_CSV_COLUMNS], rows) };
  }

  /** Two of this book's customers as they stand: a file that imports and changes nothing, to copy. */
  async sampleCsv(companyId: string) {
    const sample = await this.prisma.customer.findMany({ where: { companyId, sisterCompany: null }, orderBy: { code: 'asc' }, take: 2 });
    return { fileName: `customers-sample_${companyId}.csv`, csv: toCsv([...CUSTOMER_CSV_COLUMNS], sample.map((c) => csvRowOf(c.code, fieldsOf(c), c).map((v) => v ?? ''))) };
  }

  /** Every row checked; nothing is saved. Refused rows first. */
  async previewImport(user: RequestUser, companyId: string, csv: string, query: PaginationQueryDto) {
    const file = await this.readFile(this.prisma, companyId, csv, this.may(user), await this.customers.priceLevels(companyId));
    const ordered = [...file.rows].sort((a, b) => Number(a.ok) - Number(b.ok) || a.line - b.line);
    return {
      valid: file.rows.length - file.invalid,
      invalid: file.invalid,
      creates: file.creates.length,
      updates: file.updates.length,
      unchanged: file.unchanged,
      ...buildPaginatedResponse(ordered.slice(query.skip, query.skip + query.limit), ordered.length, query.page, query.limit),
    };
  }

  /** Applies a file with no refused rows, all or nothing, with the page's audit lines and one for the file. */
  async importCsv(user: RequestUser, companyId: string, csv: string) {
    let done: { created: number; updated: number };
    // Inventory's, read before the transaction
    const levels = await this.customers.priceLevels(companyId);
    try {
      done = await this.prisma.$transaction(
        async (tx) => {
          // One import per book at a time: the codes read stay free until commit
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`customers:import:${companyId}`}, 0))`;
          await lockOwners(tx, companyId);
          const file = await this.readFile(tx, companyId, csv, this.may(user), levels);
          if (file.invalid) {
            const first = file.rows.find((r) => !r.ok)!;
            throw new BadRequestException({
              error: ERROR_CODES.ROWS_REFUSED,
              message: `${countOf(file.invalid, 'row')} ${plural(file.invalid, 'is', 'are')} refused (first: line ${first.line}, ${first.error}). Fix the file and upload it again.`,
            });
          }
          if (!file.creates.length && !file.updates.length) {
            throw new BadRequestException({ error: ERROR_CODES.NO_CHANGES, message: 'The file adds no customer and changes none.' });
          }
          // The owners of the customers made active again and of the groups given, held for share before any customer row (the order every path keeps)
          const known = [...file.groups.values()].flatMap((g) => (typeof g === 'string' ? [] : [g.id]));
          const woken = file.updates.filter((u) => u.activeTo && u.customer.ownerId).map((u) => u.customer.ownerId as string);
          const owners = [...new Set([...known, ...woken])].sort();
          for (const ownerId of owners) await lockOwnerForAssignment(tx, companyId, ownerId);
          const ownerOf = new Map<string, CollectionOwner>();
          for (const [key, g] of file.groups) ownerOf.set(key, typeof g === 'string' ? await insertOwner(tx, user, companyId, { name: g, title: null, tallyGroup: g }, ' from a customer CSV') : g);
          for (const u of file.updates) {
            if (u.changes.length) {
              const row = await tx.customer.update({ where: { id: u.customer.id }, data: changedColumns(fieldsOf(u.customer), u.fields) });
              if (!gstinMatchesState(row.gstin, row.stateCode)) throw this.customers.gstinStateMismatch(row.gstin!, row.stateCode);
              await this.customers.auditChanges(tx, user, companyId, u.customer, u.changes, `customer CSV, line ${u.line}`);
              if (u.changes.some((c) => c.field === 'priceLevelCode')) await requestPrices(tx, 'CUSTOMER', companyId, [u.customer.id], 'PERCENT', 'the price level changed', user.id);
            }
            if (u.group !== null) await this.takeGroup(tx, user, companyId, u.customer, ownerOf.get(u.group)!, u.line);
            if (u.activeTo !== null) await this.customers.changeActive(tx, user, companyId, u.customer, u.activeTo, CSV_REASON, levels);
          }
          for (const c of file.creates) {
            const row = await this.customers.insertCustomer(tx, user, companyId, c.code, c.fields, `added from a customer CSV (line ${c.line})`, null, null, c.group === null ? null : ownerOf.get(c.group)!);
            if (!c.active) await this.customers.changeActive(tx, user, companyId, row, false, CSV_REASON, levels);
          }
          await tx.customerAuditLog.create({
            data: {
              companyId,
              customerId: null,
              actorId: user.id,
              actorRole: user.roleCode ?? 'UNKNOWN',
              action: CUSTOMER_AUDIT_ACTIONS.CUSTOMERS_IMPORTED,
              detail: `Customer CSV: ${countOf(file.creates.length, 'customer')} added, ${countOf(file.updates.length, 'customer')} changed`,
            },
          });
          return { created: file.creates.length, updated: file.updates.length };
        },
        { timeout: WRITE_TIMEOUT_MS, maxWait: WRITE_MAX_WAIT_MS },
      );
    } catch (err) {
      // A customer added on the page with a code the file adds, between the read and the insert
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new BadRequestException({ error: ERROR_CODES.CUSTOMER_CODE_EXISTS, message: 'A code in the file was added meanwhile: preview the file again.' });
      }
      throw err;
    }
    await this.refreshStatistics(companyId, done.created + done.updated);
    return done;
  }

  /**
   * ANALYZE customers after a large file has committed, in its own transaction: every list and contract-view page of customers is
   * planned from the table's statistics. Best effort, never the import's failure: it waits at most 5 seconds for a VACUUM or
   * another ANALYZE, and autoanalyze does it later otherwise. It locks out no reader or writer. A database user that neither owns
   * the table nor the database is only warned by PostgreSQL, so whether it ran is read back.
   */
  private async refreshStatistics(companyId: string, rows: number): Promise<void> {
    if (rows < ANALYZE_FROM_ROWS) return;
    const what = `Customer CSV (${companyId}), ${countOf(rows, 'customer')} touched: ANALYZE customers`;
    const started = Date.now();
    try {
      const [, , , [after]] = await this.prisma.$transaction([
        this.prisma.$executeRaw`SET LOCAL lock_timeout = '5s'`,
        this.prisma.$executeRaw`SET LOCAL statement_timeout = '30s'`,
        this.prisma.$executeRaw`ANALYZE customers`,
        this.prisma.$queryRaw<{ ran: boolean }[]>`SELECT COALESCE(last_analyze >= now(), FALSE) AS ran FROM pg_stat_user_tables WHERE relid = 'customers'::regclass`,
      ]);
      if (after?.ran) this.logger.log(`${what} took ${Date.now() - started} ms`);
      else this.logger.warn(`${what} was skipped by PostgreSQL (the database user may not analyse the table): left to autoanalyze`);
    } catch (err: any) {
      this.logger.warn(`${what} failed (${err?.meta?.code ?? err?.code ?? err?.name}): left to autoanalyze`);
    }
  }

  /** The customer under the owner of the group Tally holds it in: no pending move, so nothing goes to Tally. */
  private async takeGroup(tx: Prisma.TransactionClient, user: RequestUser, companyId: string, customer: Customer, owner: CollectionOwner, line: number) {
    await tx.customer.update({ where: { id: customer.id }, data: { ownerId: owner.id, tallyGroup: owner.tallyGroup } });
    await tx.customerAuditLog.create({
      data: {
        companyId,
        customerId: customer.id,
        ownerId: owner.id,
        actorId: user.id,
        actorRole: user.roleCode ?? 'UNKNOWN',
        action: CUSTOMER_AUDIT_ACTIONS.OWNER_CHANGED,
        detail: `${customer.name}: collection owner ${owner.name}, as Tally holds it (group ${owner.tallyGroup}); customer CSV, line ${line}`,
        reason: CSV_REASON,
      },
    });
  }

  /** The owner of a group the file names: the book's, or the group's name for one to be added; else why the row is refused. */
  private groupOwner(group: string, owners: CollectionOwner[], may: May): CollectionOwner | string | { error: string } {
    const only = (what: string, code: string) => ({ error: `tally_group: only someone allowed to ${what} (${code}) can set it. Leave it as exported, or blank` });
    if (!may.assign) return only('assign collection owners', PERMISSIONS.CUSTOMER_OWNER_ASSIGN);
    const owner = owners.find((o) => tallyGroupKeyOf(o.tallyGroup) === tallyGroupKeyOf(group));
    if (owner) return owner.active ? owner : { error: `tally_group: ${owner.name}, the owner of ${owner.tallyGroup}, is inactive. Reactivate ${owner.name} first` };
    if (!may.addOwner) return { error: `tally_group: ${group} has no collection owner yet, and only someone allowed to change settings (${PERMISSIONS.SETTINGS_MANAGE}) can add one` };
    if (group.length < MIN_OWNER_NAME || group.length > MAX_OWNER_NAME || !TEXT_PATTERN.test(group)) return { error: `tally_group: ${MIN_OWNER_NAME} to ${MAX_OWNER_NAME} letters` };
    const namesake = owners.find((o) => o.nameKey === nameKeyOf(group));
    if (namesake) return { error: `tally_group: the collection owner ${namesake.name} has the Tally group ${namesake.tallyGroup}, not ${group}. Correct that owner first` };
    return group;
  }

  private may(user: RequestUser) {
    return {
      terms: holdsPermission(user, PERMISSIONS.CUSTOMER_CREDIT_TERMS_MANAGE),
      level: holdsPermission(user, PERMISSIONS.CUSTOMER_PRICING_MANAGE),
      assign: holdsPermission(user, PERMISSIONS.CUSTOMER_OWNER_ASSIGN),
      addOwner: holdsPermission(user, PERMISSIONS.SETTINGS_MANAGE),
    };
  }

  private async readFile(db: Prisma.TransactionClient, companyId: string, text: string, may: May, levels: LevelName[]): Promise<ReadFile> {
    const mayChangeTerms = may.terms;
    const grid = parseCsv(text);
    if (!grid.length) throw new BadRequestException({ error: ERROR_CODES.EMPTY_FILE, message: 'The file is empty: download the customers, edit the file and upload it again.' });
    const header = grid[0].map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, '_'));
    const unknown = header.filter((h) => !(CUSTOMER_CSV_COLUMNS as readonly string[]).includes(h));
    if (!header.includes('code') || unknown.length) {
      throw new BadRequestException({
        error: ERROR_CODES.BAD_HEADER,
        message: `The first row must name the columns, code first: ${CUSTOMER_CSV_COLUMNS.join(', ')}.${unknown.length ? ` Not known: ${unknown.join(', ')}.` : ''}`,
      });
    }
    if (grid.length - 1 > MAX_IMPORT_ROWS) {
      throw new BadRequestException({ error: ERROR_CODES.TOO_MANY_ROWS, message: `The file has ${grid.length - 1} rows: at most ${MAX_IMPORT_ROWS} can be read at once.` });
    }
    const cellOf = (r: string[]) => (column: CustomerCsvColumn) => (header.indexOf(column) >= 0 ? (r[header.indexOf(column)] ?? '').trim() : '');
    const codes = [...new Set(grid.slice(1).map((r) => cellOf(r)('code')).filter(Boolean))];
    // A file may name 10,000 codes: MAX_BINDS of them a statement
    const found: (Customer & { owner: CollectionOwner | null })[] = await inChunks(codes, (some) =>
      db.customer.findMany({ where: { companyId, code: { in: some } }, include: { owner: true }, take: some.length }),
    );
    const byCode = new Map(found.map((c) => [c.code, c]));

    const owners = header.includes('tally_group') ? await db.collectionOwner.findMany({ where: { companyId }, take: MAX_OWNERS }) : [];

    const out: ReadFile = { rows: [], creates: [], updates: [], groups: new Map(), unchanged: 0, invalid: 0 };
    const seen = new Set<string>();
    grid.slice(1).forEach((r, i) => {
      const line = i + 2;
      const cell = cellOf(r);
      const code = cell('code');
      const customer = byCode.get(code) ?? null;
      const fail = (error: string) => {
        out.invalid++;
        out.rows.push({ line, ok: false, error, code, name: cell('name') || customer?.name || '', action: null, changes: null });
      };
      if (!code) return fail('No code: every row names its customer by code');
      if (!CODE_PATTERN.test(code)) return fail(`code: "${code}" (1 to 30 letters, digits or / _ . -)`);
      if (seen.has(code)) return fail(`The code ${code} is listed twice`);
      seen.add(code);
      const read = readCustomerRow(cell, customer ? fieldsOf(customer) : null, levels);
      if (!read.ok) return fail(read.error);
      const active = readActiveCell(cell('active'));
      if (active === undefined) return fail(`active: "${cell('active')}" is not yes or no`);
      const groupCell = cell('tally_group').replace(/\s+/g, ' ');
      const step = groupStep(groupCell, customer);
      if (typeof step === 'object') return fail(step.error);
      const sister = cell('sister_company').trim().toUpperCase();
      if (sister && sister !== (customer?.sisterCompany ?? '')) return fail(`sister_company: the sister mark is set on the customer's page, not by a file`);
      if (customer?.sisterCompany) {
        const touched = changesOf(fieldsOf(customer), read.fields).length > 0 || step !== 'KEEP' || (active !== null && active !== customer.active);
        if (touched) return fail(`${customer.name} is the sister company's ledger: it is kept by its own rules`);
        out.unchanged++;
        out.rows.push({ line, ok: true, error: null, code, name: customer.name, action: 'UNCHANGED', changes: null });
        return;
      }
      if (!may.level && read.fields.priceLevelCode !== (customer?.priceLevelCode ?? null)) {
        return fail('price_level: only someone allowed to manage customer prices (customer:pricing_manage) can set it. Leave it as exported, or blank');
      }
      let group: string | null = null;
      if (step === 'TAKE') {
        const owner = this.groupOwner(groupCell, owners, may);
        if (typeof owner === 'object' && 'error' in owner) return fail(owner.error);
        group = tallyGroupKeyOf(groupCell);
        if (!out.groups.has(group)) out.groups.set(group, owner);
      }
      if (!customer) {
        // A new customer is a cash customer unless the person may give credit (D-C2); 0 and 0 written out are the cash terms
        const credit = termsChanges({ ...CASH_CUSTOMER_TERMS }, { creditLimit: read.fields.creditLimit, creditDays: read.fields.creditDays, creditCycle: null });
        if (credit.length && !mayChangeTerms) {
          return fail(`${describeValues(credit)}: only someone allowed to manage credit terms (customer:credit_terms_manage) can give a new customer credit. Leave credit_limit and credit_days blank for a cash customer, or ask the supervisor.`);
        }
        out.creates.push({ line, code, fields: read.fields, active: active ?? true, group });
        out.rows.push({ line, ok: true, error: null, code, name: read.fields.name, action: 'NEW', changes: null });
        return;
      }
      const changes = changesOf(fieldsOf(customer), read.fields);
      const activeTo = active !== null && active !== customer.active ? active : null;
      if (activeTo && customer.owner && !customer.owner.active) {
        return fail(`active: its collection owner ${customer.owner.name} is inactive. Give the customer another owner, or reactivate ${customer.owner.name}, first`);
      }
      const level = activeTo ? levels.find((l) => l.code === read.fields.priceLevelCode) : undefined;
      if (level && !level.active) return fail(`active: its price level ${level.name} is inactive. Give the customer another level, or reactivate ${level.name}, first`);
      const terms = changes.filter((c) => CREDIT_TERMS_FIELDS.includes(c.field));
      if (terms.length && !mayChangeTerms) {
        return fail(`${describeChanges(terms)}: only someone allowed to manage credit terms (customer:credit_terms_manage) can change them. Leave credit_limit and credit_days as exported, or blank, or ask the supervisor.`);
      }
      const touched = changes.length > 0 || activeTo !== null || group !== null;
      if (touched) out.updates.push({ line, customer, fields: read.fields, changes, activeTo, group });
      else out.unchanged++;
      const said = [...(changes.length ? [describeChanges(changes)] : []), ...(group !== null ? [`Tally group ${customer.tallyGroup ?? UNASSIGNED_GROUP} → ${groupCell}`] : []), ...(activeTo !== null ? [`Active ${activeTo ? 'no → yes' : 'yes → no'}`] : [])].join('; ');
      out.rows.push({ line, ok: true, error: null, code, name: read.fields.name, action: touched ? 'UPDATE' : 'UNCHANGED', changes: touched ? said : null });
    });
    return out;
  }
}
