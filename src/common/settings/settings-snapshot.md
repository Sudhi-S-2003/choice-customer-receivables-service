# settings-snapshot.ts: the tables

Company settings as last known good (0.2.0 D2-47). The same `settings-snapshot.ts` is in compliance and in every service that
reads compliance's settings (order-sales, receivables, procurement, logistics, inventory). A reading service copies this block
into its `schema.prisma` and its one `init` migration, unchanged. Compliance needs no table: it only validates and announces.

## schema.prisma

```prisma
// Company settings as last known good (0.2.0 D2-47, common/settings/settings-snapshot.ts): one row per company, the only source
// a request reads. settings is null until a valid version came; knownVersion is the highest version announced, stored or not
model SettingsSnapshot {
  companyId    String    @id
  settings     Json?
  version      Int       @default(0)
  checksum     String?
  fetchedAt    DateTime? @db.Timestamptz(3)
  verifiedAt   DateTime? @db.Timestamptz(3)
  knownVersion Int       @default(0)
  problem      String?
  updatedAt    DateTime  @default(now()) @db.Timestamptz(3)

  @@map("settings_snapshot")
}

// The minute's refresh gate: the copy that inserts the minute's row runs it. Kept a day
model SettingsRefreshRun {
  minute     DateTime  @id @db.Timestamptz(3)
  ranBy      String
  startedAt  DateTime  @db.Timestamptz(3)
  finishedAt DateTime? @db.Timestamptz(3)
  outcome    String?

  @@map("settings_refresh_runs")
}

// The settings alerts raised and not yet resolved (companyId '' for the check-failing alert)
model SettingsAlert {
  alert     String
  companyId String
  raisedAt  DateTime @db.Timestamptz(3)
  detail    String

  @@id([alert, companyId])
  @@map("settings_alerts")
}
```

## init migration

```sql
-- CreateTable
CREATE TABLE "settings_snapshot" (
    "companyId" TEXT NOT NULL,
    "settings" JSONB,
    "version" INTEGER NOT NULL DEFAULT 0,
    "checksum" TEXT,
    "fetchedAt" TIMESTAMPTZ(3),
    "verifiedAt" TIMESTAMPTZ(3),
    "knownVersion" INTEGER NOT NULL DEFAULT 0,
    "problem" TEXT,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "settings_snapshot_pkey" PRIMARY KEY ("companyId")
);

-- CreateTable
CREATE TABLE "settings_refresh_runs" (
    "minute" TIMESTAMPTZ(3) NOT NULL,
    "ranBy" TEXT NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "finishedAt" TIMESTAMPTZ(3),
    "outcome" TEXT,

    CONSTRAINT "settings_refresh_runs_pkey" PRIMARY KEY ("minute")
);

-- CreateTable
CREATE TABLE "settings_alerts" (
    "alert" TEXT NOT NULL,
    "companyId" TEXT NOT NULL,
    "raisedAt" TIMESTAMPTZ(3) NOT NULL,
    "detail" TEXT NOT NULL,

    CONSTRAINT "settings_alerts_pkey" PRIMARY KEY ("alert","companyId")
);
```

## Wiring

- `src/infrastructure/settings/settings-snapshot.service.ts` (the same in each reader but for the service name): the pool onto
  compliance (`COMPLIANCE_READ_DATABASE_URL`, at most 2 connections), the ticks (`SETTINGS_REFRESH_ENABLED`), the consumer of
  `compliance-settings-events` (group `<KAFKA_GROUP_ID>-settings`), and `current(companyId)` for requests.
- Every setting a request uses comes from `current()`; there is no environment fallback for any of them.
- Tests: `test/settings-snapshot-db.ts`, the same in each reader (`SETTINGS_TEST_DATABASE_URL`).
