# Staging and release checklist

This checklist prepares an isolated staging environment; it does not authorize
production changes or deployment.

## Before staging

- Create a staging database and staging-only frontend/backend projects. Confirm
  the backend `MONGO_URI` names only the staging database.
- Copy `.env.staging.example` into the deployment dashboard manually. Generate
  distinct JWT and cron secrets; never commit populated environment files.
- Keep WhatsApp in dry-run mode, AI disabled, Firebase messaging disabled, and
  email/payment-reminder automation disabled during smoke tests.
- Do not run `seed:fresh` against a shared, staging, or production database.
  The payment demo seeder is hard-guarded to the isolated local
  `payment_demo_06d` database.

## Manual staging deployment commands (not executed)

Create and link separate Vercel staging projects first: set the frontend Root
Directory to `frontend` and the API Root Directory to `server`. Add the
variables from each `.env.staging.example` to the corresponding project's
Preview environment, then deploy only Preview builds:

```sh
cd frontend
npm ci
npm run build
vercel deploy --yes

cd ../server
npm ci
vercel deploy --yes
```

Confirm the Vercel CLI is linked to the staging projects and do not add
`--prod`. These commands are preparation only; deployment requires separate
authorization.

## Functional smoke tests

- Authenticate as a staging-only admin and confirm role-restricted routes deny
  employee accounts where appropriate.
- Exercise invoice review/issue/PDF, verified-payment receipt history/PDF, and
  reversal-aware receipt status using synthetic records.
- Confirm client finance shows pending promises separately from verified
  receipts, and that Sales users see only assigned work.
- Download CSV/XLSX reports and client statements; confirm date/status filters
  and synthetic data match the displayed totals.
- Verify uploads remain accessible after a backend restart before allowing
  invoice-logo or other uploads.

## Release blockers

- Do not rely on Vercel `/tmp` for durable uploads. Configure and test persistent
  object storage before enabling document uploads.
- Socket.IO needs a persistent server; the current serverless Vercel entrypoint
  does not start it. Use a persistent host or explicitly accept the realtime
  limitation before a release.
- Confirm backups, monitoring, access controls, retention, and a rollback plan
  for the staging platform before considering production readiness.
- Production deployment, live customer communications, and production database
  changes require separate authorization and are outside this checklist.
