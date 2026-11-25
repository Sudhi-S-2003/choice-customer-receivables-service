#!/usr/bin/env node
// Local development only: drops this service's database, rebuilds it from prisma/migrations, applies the contract
// views and loads the seed. A bare `prisma migrate reset` or `db push --force-reset` loses the views and reader roles.
require('dotenv').config();
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const schema = fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8');
const urlName = schema.match(/url\s*=\s*env\("([A-Z0-9_]+)"\)/)[1];
const url = process.env[urlName];
if (!url) throw new Error(`${urlName} is not set`);

const host = new URL(url).hostname;
if (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)) {
  console.error(`Refusing to reset ${host}: this script only runs against a local database, outside production.`);
  process.exit(1);
}

const prisma = (...args) => execFileSync(process.execPath, ['node_modules/prisma/build/index.js', ...args], { cwd: root, stdio: 'inherit' });
prisma('migrate', 'reset', '--force', '--skip-seed');
if (fs.existsSync(path.join(root, 'prisma/sql/contract-views.sql'))) {
  prisma('db', 'execute', '--file', 'prisma/sql/contract-views.sql', '--schema', 'prisma/schema.prisma');
  // The views read the business zone from business_time_zone(), a stub that refuses until this writes BUSINESS_TIME_ZONE
  execFileSync(process.execPath, ['scripts/set-business-zone.js'], { cwd: root, stdio: 'inherit' });
  // The views create the reader role with no password; locally it gets the sample one .env.example uses
  execFileSync(process.execPath, ['scripts/set-reader-password.js', '--local'], { cwd: root, stdio: 'inherit' });
}
prisma('db', 'seed');
