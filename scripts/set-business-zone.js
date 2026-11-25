#!/usr/bin/env node
// Writes the business zone into this service's database, for the views that need "today" or an instant's business date
// (P9, choice-doc plans/DATES-AND-TIME.md section 12.2). prisma/sql/contract-views.sql creates business_time_zone() as a stub
// that refuses; this replaces it with one that returns BUSINESS_TIME_ZONE.
//   npm run db:views            (the views file, then this)
//   npm run db:business-zone    (this alone, after BUSINESS_TIME_ZONE changes)
// A function and not a database setting: ALTER DATABASE ... SET choice.business_time_zone needs a superuser (PostgreSQL 15 and
// later refuse a custom setting to the database owner), and the migration role is only the owner. A function the owner writes
// needs nothing more, and a reader through PgBouncer gets it with no session setting.
// The zone is checked as the date module's isTimeZone checks it: an IANA name Temporal knows, with a "/" or exactly UTC, never
// an offset (+05:30) or an abbreviation (IST). Anything else stops here, before any connection, with exit code 1.
// It runs on the owner connection: the direct URL (no pooler) when schema.prisma names one, else the URL.
// One file, byte for byte the same in every service that has it (order-sales, customer-receivables, compliance-einvoice,
// inventory-godown, procurement-payables): change it in all of them or in none.
require('dotenv').config();
const { Client } = require('pg');
const fs = require('fs');
const path = require('path');

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

/** The zone as Temporal spells it ("asia/kolkata" is "Asia/Kolkata"), or null when it is not an IANA time zone name. */
function checkedZone(name) {
  if (typeof Temporal === 'undefined') fail('Temporal is not available: this script needs Node 26 or later.');
  const zone = String(name).trim();
  if (!zone.includes('/') && zone.toUpperCase() !== 'UTC') return null;
  if (/^[+\-−]?\d/.test(zone)) return null;
  try {
    return Temporal.Now.zonedDateTimeISO(zone).timeZoneId;
  } catch {
    return null;
  }
}

const asked = process.env.BUSINESS_TIME_ZONE || 'Asia/Kolkata';
const zone = checkedZone(asked);
if (!zone) fail(`BUSINESS_TIME_ZONE "${asked}" is not an IANA time zone name such as Asia/Kolkata: nothing was written.`);
// IANA names are letters, digits and _ + - /. Temporal only returns such names, but the name is written into the function's
// body, so it is checked again here
if (!/^[A-Za-z0-9_+\-/]+$/.test(zone)) fail(`BUSINESS_TIME_ZONE "${zone}" has characters no IANA name has: nothing was written.`);

const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
const urlName = (schema.match(/\burl\s*=\s*env\("([A-Z0-9_]+)"\)/) || [])[1];
const directName = (schema.match(/\bdirectUrl\s*=\s*env\("([A-Z0-9_]+)"\)/) || [])[1];
const url = (directName && process.env[directName]) || (urlName && process.env[urlName]);
if (!url) fail(`${[directName, urlName].filter(Boolean).join(' or ')} is not set`);

// Exported so a test can wait for the run to end; nothing else uses it
module.exports = (async () => {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    // DDL takes no bound parameters: the zone, already checked, goes in as an escaped literal inside its own dollar quotes
    await client.query(
      `CREATE OR REPLACE FUNCTION business_time_zone() RETURNS text LANGUAGE sql STABLE PARALLEL SAFE AS $zone$ SELECT ${client.escapeLiteral(zone)}::text $zone$`,
    );
    const { rows } = await client.query('SELECT current_database() AS db, business_time_zone() AS zone');
    console.log(`Business time zone of ${rows[0].db}: ${rows[0].zone}.`);
  } finally {
    await client.end();
  }
})().catch((err) => fail(`Could not write the business time zone: ${err.code ?? err.name}: ${err.message}`));
