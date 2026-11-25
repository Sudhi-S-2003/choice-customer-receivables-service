/**
 * Every read of many rows in src, found in the syntax tree (the paging audit, 24 Nov 2026): Prisma's findMany and groupBy, its raw
 * statements, and the contract readers' own SQL. The same file is in each service that has test/query-register.ts, which lists the
 * ones that name no limit of their own with what bounds them, and fails on a new one. A list that asks Prisma for a relation's `_count`
 * is listed too, whatever its limit: Prisma joins a count of the WHOLE other table to the page (2,000,000 rows read and 2 seconds for
 * a page of 26, at 500,000 orders). Count the page's own rows by a groupBy on their ids.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';
import * as ts from 'typescript';

export interface QuerySite {
  /** "file#method model.findMany", "file#method raw", "file#method reader"; "(2)" and on for the next of the same in one method. */
  key: string;
  line: number;
  /** What limits it, when the call itself does: take, the list helper, LIMIT, one row by its whole key. */
  bounded: string | null;
  text: string;
}

const RAW = new Set(['$queryRaw', '$queryRawUnsafe', '$executeRaw', '$executeRawUnsafe']);
const READERS = new Set(['query', 'readQuery']);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? [path] : [];
  });
}

/** The method, function or named arrow the node is in. */
function enclosing(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if ((ts.isMethodDeclaration(n) || ts.isFunctionDeclaration(n)) && n.name) return n.name.getText();
    if (ts.isConstructorDeclaration(n)) return 'constructor';
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(n.parent) && ts.isSourceFile(n.parent.parent.parent.parent)) return n.parent.name.getText();
  }
  return '(file)';
}

/** A property of the call's first argument, or of an object spread into it. */
function property(arg: ts.Expression | undefined, name: string): ts.Expression | null {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return null;
  for (const p of arg.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText() === name) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p) && p.name.getText() === name) return p.name;
  }
  return null;
}

/** The call is a callback of the list helper, which passes it the where, the order and the take. */
function inListHelper(call: ts.CallExpression): boolean {
  const arg = call.arguments[0];
  const spreads = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.filter(ts.isSpreadAssignment).map((s) => s.expression.getText()) : [];
  const names = arg && ts.isIdentifier(arg) ? [arg.text] : spreads;
  for (let n: ts.Node | undefined = call.parent; n; n = n.parent) {
    if (ts.isArrowFunction(n) && n.parameters.length === 1 && names.includes(n.parameters[0].name.getText()) && ts.isCallExpression(n.parent)) {
      return /^(boundedList|readRange)$/.test(n.parent.expression.getText());
    }
  }
  return false;
}

/** A `_count: { select }` anywhere in the call's argument: a relation counted beside the rows. */
function relationCount(arg: ts.Node | undefined): boolean {
  if (!arg) return false;
  let found = false;
  const look = (n: ts.Node): void => {
    if (ts.isPropertyAssignment(n) && n.name.getText() === '_count' && /\bselect\b/.test(n.initializer.getText())) found = true;
    ts.forEachChild(n, look);
  };
  look(arg);
  return found;
}

/** What the text of a statement says limits it: a LIMIT, or nothing. Comments are left out. */
function sqlLimit(sql: string): string | null {
  return /\bLIMIT\b/i.test(sql.replace(/--[^\n]*/g, '')) ? 'LIMIT' : null;
}

export function scan(root: string): QuerySite[] {
  const sites: QuerySite[] = [];
  const seen = new Map<string, number>();
  for (const path of files(root).sort()) {
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const file = relative(root, path).split(sep).join('/');
    const add = (node: ts.Node, what: string, bounded: string | null) => {
      const base = `${file}#${enclosing(node)} ${what}`;
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      const { line } = source.getLineAndCharacterOfPosition(node.getStart());
      sites.push({ key: n === 1 ? base : `${base} (${n})`, line: line + 1, bounded, text: node.getText().replace(/\s+/g, ' ').slice(0, 200) });
    };
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const op = node.expression.name.text;
        const on = node.expression.expression;
        if ((op === 'findMany' || op === 'findFirst') && ts.isPropertyAccessExpression(on) && relationCount(node.arguments[0])) {
          add(node, `${on.name.text}.${op} relation _count`, null);
        }
        if ((op === 'findMany' || op === 'groupBy') && ts.isPropertyAccessExpression(on)) {
          const take = property(node.arguments[0], 'take');
          // take: ids.length is only as bounded as the list is: registered
          const bounded = inListHelper(node) ? 'the list helper' : take && !/\.length\b/.test(take.getText()) ? `take ${take.getText()}` : null;
          add(node, `${on.name.text}.${op}`, bounded);
        } else if (RAW.has(op) || (READERS.has(op) && /pool|^this$|reader|client|^pg$/i.test(on.getText()))) {
          const sql = node.arguments.map((a) => a.getText()).join(' ');
          add(node, RAW.has(op) ? 'raw' : 'reader', sqlLimit(sql));
        }
      }
      if (ts.isTaggedTemplateExpression(node)) {
        const tag = ts.isPropertyAccessExpression(node.tag) ? node.tag.name.text : '';
        if (RAW.has(tag)) add(node, 'raw', sqlLimit(node.template.getText()));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return sites;
}

/** The sites nothing in the call limits and the register does not explain, and the register's entries that no longer exist. */
export function audit(root: string, register: Record<string, string>): { unexplained: QuerySite[]; stale: string[]; sites: QuerySite[] } {
  const sites = scan(root);
  const open = sites.filter((s) => s.bounded === null);
  const keys = new Set(open.map((s) => s.key));
  return { sites, unexplained: open.filter((s) => !register[s.key]?.trim()), stale: Object.keys(register).filter((k) => !keys.has(k)) };
}
