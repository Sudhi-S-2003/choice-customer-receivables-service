import { BadRequestException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { Customer, Prisma } from '@prisma/client';
import { ERROR_CODES } from '../../common/constants/business.constants';
import { RequestUser } from '../../common/decorators/current-user.decorator';
import { buildPaginatedResponse, PaginationQueryDto } from '../../common/dto/pagination.dto';
import { parseCsv, toCsv } from '../../common/utils/csv.util';
import { countOf, plural } from '../../common/utils/plural.util';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { CUSTOMER_AUDIT_ACTIONS } from '../../common/constants/business.constants';
import { changesOf, CODE_PATTERN, csvRowOf, CUSTOMER_CSV_COLUMNS, CustomerCsvColumn, CustomerFields, describeChanges, FieldChange, fieldsOf, readCustomerRow } from './customer-master.rules';
import { CustomersService } from './customers.service';

const MAX_IMPORT_ROWS = 10_000;
const MAX_EXPORTED = 50_000; // Customers of one book in one file
const EXPORT_BATCH = 1_000;
const WRITE_TIMEOUT_MS = 120_000;
const WRITE_MAX_WAIT_MS = 10_000;

export interface CustomerImportRow {
  line: number;
  ok: boolean;
  error: string | null;
  code: string;
  name: string;
  action: 'NEW' | 'UPDATE' | 'UNCHANGED' | null;
  changes: string | null;
}

interface ReadFile {
  rows: CustomerImportRow[];
  creates: { line: number; code: string; fields: CustomerFields }[];
  updates: { line: number; customer: Customer; fields: CustomerFields; changes: FieldChange[] }[];
  unchanged: number;
  invalid: number;
}

/**
 * Customers by CSV (customer:manage), per book: export the book's customers, edit, and import them again after a preview.
 * A row's code names the customer: a known code changes it (a blank cell keeps the value), a new code adds one. The same
 * rules and audit lines as the page (customers.service.ts): a valid GSTIN from the customer's state, credit terms on their
 * own audit line. Channel, owner and outstanding are not in the file: they move through their own screens.
 */
@Injectable()
export class CustomerImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly customers: CustomersService,
  ) {}

  /** This book's customers by code, as a CSV to edit and import again. The sister company's own ledger is left out, as in the
   * sample: the import refuses that row, so an export holding it could not be imported unedited. */
  async exportCsv(companyId: string) {
    const count = await this.prisma.customer.count({ where: { companyId, sisterCompany: null } });
    if (count > MAX_EXPORTED) {
      throw new UnprocessableEntityException({ error: ERROR_CODES.RANGE_TOO_LARGE, message: `The book has ${count} customers, more than one file holds (${MAX_EXPORTED}).` });
    }
    const rows: (string | number)[][] = [];
    let after: string | null = null;
    for (;;) {
      const batch: Customer[] = await this.prisma.customer.findMany({
        where: { companyId, sisterCompany: null, ...(after ? { code: { gt: after } } : {}) },
        orderBy: { code: 'asc' },
        take: EXPORT_BATCH,
      });
      rows.push(...batch.map((c) => csvRowOf(c.code, fieldsOf(c)).map((v) => v ?? '')));
      if (batch.length < EXPORT_BATCH) break;
      after = batch[batch.length - 1].code;
    }
    return { fileName: `customers_${companyId}.csv`, csv: toCsv([...CUSTOMER_CSV_COLUMNS], rows) };
  }

  /** Two of this book's customers as they stand: a file that imports and changes nothing, to copy. */
  async sampleCsv(companyId: string) {
    const sample = await this.prisma.customer.findMany({ where: { companyId, sisterCompany: null }, orderBy: { code: 'asc' }, take: 2 });
    return { fileName: `customers-sample_${companyId}.csv`, csv: toCsv([...CUSTOMER_CSV_COLUMNS], sample.map((c) => csvRowOf(c.code, fieldsOf(c)).map((v) => v ?? ''))) };
  }

  /** Every row checked; nothing is saved. Refused rows first. */
  async previewImport(companyId: string, csv: string, query: PaginationQueryDto) {
    const file = await this.readFile(this.prisma, companyId, csv);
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
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // One import per book at a time: the codes read stay free until commit
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`customers:import:${companyId}`}, 0))`;
          const file = await this.readFile(tx, companyId, csv);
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
          for (const u of file.updates) {
            await tx.customer.update({ where: { id: u.customer.id }, data: u.fields });
            await this.customers.auditChanges(tx, user, companyId, u.customer, u.changes, `customer CSV, line ${u.line}`);
          }
          for (const c of file.creates) await this.customers.insertCustomer(tx, user, companyId, c.code, c.fields, `added from a customer CSV (line ${c.line})`);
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
  }

  private async readFile(db: Prisma.TransactionClient, companyId: string, text: string): Promise<ReadFile> {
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
    const found = codes.length ? await db.customer.findMany({ where: { companyId, code: { in: codes } }, take: codes.length }) : [];
    const byCode = new Map(found.map((c) => [c.code, c]));

    const out: ReadFile = { rows: [], creates: [], updates: [], unchanged: 0, invalid: 0 };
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
      if (customer?.sisterCompany) return fail(`${customer.name} is the sister company's ledger: it is kept by its own rules`);
      const read = readCustomerRow(cell, customer ? fieldsOf(customer) : null);
      if (!read.ok) return fail(read.error);
      if (!customer) {
        out.creates.push({ line, code, fields: read.fields });
        out.rows.push({ line, ok: true, error: null, code, name: read.fields.name, action: 'NEW', changes: null });
        return;
      }
      const changes = changesOf(fieldsOf(customer), read.fields);
      if (changes.length) out.updates.push({ line, customer, fields: read.fields, changes });
      else out.unchanged++;
      out.rows.push({ line, ok: true, error: null, code, name: read.fields.name, action: changes.length ? 'UPDATE' : 'UNCHANGED', changes: changes.length ? describeChanges(changes) : null });
    });
    return out;
  }
}
