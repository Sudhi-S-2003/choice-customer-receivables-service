import { types } from 'pg';

/**
 * The pg-reader pattern (P9, choice-doc plans/DATES-AND-TIME.md section 12): how every reader of another service's views turns
 * PostgreSQL values into JavaScript, set once for the process. Imported by every file that opens a pg Pool. The same file in every
 * service.
 *  - date (1082) is a business date: kept as its YYYY-MM-DD text. A Date would be midnight in some zone, and could move a day.
 *  - timestamptz (1184) carries its offset: pg's own parser gives the Date at that moment, whatever the process zone.
 *  - timestamp without time zone (1114) holds UTC by Prisma's convention: read as UTC. Only the views of services not yet on
 *    timestamptz still have it; this line goes when the last of them moves (P9a).
 * Instants go to SQL as ISO strings with ::timestamptz (sqlInstant), never as Date parameters, which pg writes in the process's
 * local time.
 */
types.setTypeParser(1082, (value: string) => value);
types.setTypeParser(1114, (value: string) => new Date(`${value.replace(' ', 'T')}Z`));

/** An instant as a SQL parameter, for `$n::timestamptz`: its ISO string in UTC. */
export const sqlInstant = (instant: Date): string => instant.toISOString();
