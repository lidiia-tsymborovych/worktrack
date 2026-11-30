# WorkTrack

WorkTrack is a full-stack time tracking application for a services company.
Employees log their week against the projects they are assigned to; managers
see their team's week, plan upcoming work and correct time; the owner sees the
whole company, locks finished months and exports billable hours for invoicing.

**[Live demo →](https://worktrack-sepia.vercel.app)**

**Try the demo** on the landing page builds a company of your own with a few
months of sample data and signs you in as its owner, with no account or
password; a bar at the top switches you to a manager or an employee, and the
company is deleted after a day. Signing up instead creates an empty company.
The demo runs on free hosting: after a quiet spell the first request can take
up to a minute while the server wakes up.

| Team time | Log my time |
| :---: | :---: |
| ![Team time: a manager's view of the team's week](docs/images/team-time.png) | ![Log my time: an employee's weekly timesheet](docs/images/timesheet.png) |
| **Planning** | **Reports** |
| ![Planning: a month of planned work per person and project](docs/images/planning.png) | ![Reports: logged, planned and billable time over a period](docs/images/reports.png) |

<details>
<summary>More screenshots</summary>

**The plan on an employee's timesheet**

![Log my time with the week's plan shown under logged entries](docs/images/timesheet-plans.png)

**Where the time went, by kind of work**

![Reports: hours split by activity category](docs/images/reports-breakdown.png)

</details>

## Features

- **Three roles.** Owner, Manager and Employee, each with their own
  navigation. A manager sees and manages only the teams they lead.
- **Weekly timesheet.** Log, edit and delete time against assigned projects
  and activities, marked billable or not, with the week's figures against
  expected hours. On a phone the week turns into a list of days.
- **Team time.** One grid of the team's week, with search, filters and sorting
  kept in the URL, where a manager corrects time and records absences.
- **Planning.** Plan people by project over a week or a month, with available
  hours, absences and over-planning shown as you go. Plans are advisory and
  never block logging.
- **Absences and capacity.** Whole or part-day absences reduce expected hours;
  working hours per person can change from any date.
- **Reports and export.** Logged against expected, planned and billable time
  over any period, a "Needs attention" summary, and an Excel export split by
  client, project and billability.
- **Period locking.** Each month locks itself a week after it ends; the owner
  can reopen and close it again, with a record of who did it.
- **Accounts.** Email and password or Google sign-in, invitations, password
  reset, and a setup wizard for a new company.

## Technical highlights

- **Permissions enforced in the backend.** Every query is scoped to the
  company, and manager access narrows to the teams they lead. A test lists
  every route with the roles it allows, so a change in access cannot slip
  through unnoticed. [`docs/permission-model.md`](docs/permission-model.md)
  explains the model.
- **Session security.** HTTP-only cookies, rotating refresh tokens that
  survive concurrent refreshes, and rate limits per session and per account.
  The browser never calls the backend directly: a Next.js proxy forwards
  `/api/backend/*`, keeping the cookies on the frontend's own domain.
- **Tests against a real database.** The backend tests run real SQL on
  PostgreSQL; the frontend uses Vitest and Testing Library.
- **CI on every pull request.** Formatting, lint with no warnings allowed,
  typecheck, build and tests for both apps, with migrations run on an empty
  database first. `main` accepts only squash-merged pull requests that pass.
- **A demo for each visitor.** "Try the demo" builds a company of the
  visitor's own from the same seed the local database uses, in one transaction
  and with no passwords, and deletes it after a day; a cap on live demos keeps
  the free database in bounds.
- **Safe migrations for the hosted database.** `make migrate-neon` shows a dry
  run that classes each pending migration as additive, data-only or
  destructive, and applies them only after the database name is typed back.

## Tech Stack

- **Frontend:** Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS
  v4, shadcn/ui, TanStack Query, React Hook Form, Zod
- **Backend:** NestJS 12, TypeORM, PostgreSQL 16, Passport (JWT, Google
  OAuth), Swagger, write-excel-file, Resend for email
- **Testing:** Jest against PostgreSQL (backend), Vitest and Testing Library
  (frontend)
- **Tooling and hosting:** npm workspaces, Docker Compose (PostgreSQL only),
  Makefile, GitHub Actions, Dependabot; Vercel, Render and Neon

## Project Structure

An npm-workspaces monorepo with both applications. Locally both apps run on
your machine and only PostgreSQL runs in Docker.

```text
worktrack/
├── apps/
│   ├── frontend/
│   └── backend/
├── docker-compose.dev.yml
├── Makefile
└── package.json
```

## Getting Started

### Prerequisites

- Node.js 24 (see `.nvmrc`) and npm
- Docker with Docker Compose, for PostgreSQL. The Makefile uses the
  `docker compose` plugin, or the standalone `docker-compose` when the plugin
  is missing.

### Installation

Install dependencies:

```bash
npm ci
```

Create the env files from the samples. The sample values work as they are for
local development; [Environment Variables](#environment-variables) explains them:

```bash
cp .env.sample .env                          # Postgres credentials for Docker
cp apps/backend/.env.sample apps/backend/.env
cp apps/frontend/.env.sample apps/frontend/.env
```

For the first project setup (or after resetting the database), create the
schema and the test data:

```bash
make setup
```

This starts PostgreSQL, runs all database migrations and seeds the test data.

`make seed` creates one test company with users in each role, teams, projects
and activities, time and absences from 1 June 2026 up to the day you seed and
plans a few weeks ahead, plus the edge cases the tests and screens need (someone
on no team, long names, archived and deactivated records). Running it again adds only what is missing;
to rebuild everything, run `make down-hard` and then `make setup`. The seed
ends by printing the owner's login and the one password every test account
shares, and writes all the logins to `apps/backend/docs/TEST-CREDENTIALS.md`
(ignored by Git) every time you seed. What gets created, and the optional `SEED_*` settings it reads,
are in `apps/backend/src/seed/seed-config.ts`.

The seed writes only to a local database: it stops before connecting when
`NODE_ENV` is `production`, `DATABASE_SSL` is `true`, or the database host is
not `localhost`, `127.0.0.1` or `::1`, so it can never run against Neon.

### Running

```bash
make dev
```

This starts PostgreSQL in Docker, then the backend (<http://localhost:3001>)
and the frontend (<http://localhost:3000>) in the same terminal, each line
prefixed with the app it came from. The frontend is ready first; until the
backend's `Nest application successfully started` line, a signed-in page shows
"WorkTrack is waking up" and opens by itself once the backend answers. Both
reload on file changes.
`Ctrl+C` stops the two apps; PostgreSQL keeps running until `make down`.

After pulling a change to `package.json` or `package-lock.json`, run
`npm ci` again.

## Available Commands

```bash
make dev        # Start PostgreSQL, then the backend and frontend; Ctrl+C stops the apps
make db         # Start PostgreSQL only
make down       # Stop PostgreSQL, keep its data
make down-hard  # Stop PostgreSQL and delete its data
make migrate    # Run database migrations
make migrate-neon  # Dry run of pending migrations against Neon; APPLY=1 applies (see docs/workflow.md)
make seed       # Seed the test company and write TEST-CREDENTIALS.md
make init       # Run migrations and seed data
make setup      # First-time project setup (same as init)
make test       # Run backend tests against the local database
```

The same checks CI runs are available from the repository root. Each fans out
across both applications, skipping any that does not define the script:

```bash
npm run format:check
npm run lint
npm run typecheck
npm run build
```

The backend tests run against the local database; `make test` starts
PostgreSQL first if it is not running. Each spec keeps to its own throwaway company, so your
data is safe; [`docs/workflow.md`](docs/workflow.md) has the details. The
frontend tests run anywhere:

```bash
make test                          # backend
npm run test -w apps/frontend      # frontend
```

## Environment Variables

Each application manages its own environment configuration, copied from its
sample during setup. The samples list every variable, marked required or
optional, and are the contract for what a deployment needs. The backend
validates them at startup and refuses to boot if a required one is missing.

Worth knowing:

- The root `.env` sets the Postgres container's credentials. They must match
  `DB_USERNAME`, `DB_PASSWORD` and `DB_NAME` in `apps/backend/.env`.
- The container publishes PostgreSQL on port **5433**, not 5432, so a PostgreSQL
  installed on the machine (Homebrew, Postgres.app) can keep 5432. The backend
  sample already uses `DB_PORT=5433`.
- Hosted databases hand out a single connection URL instead of separate values.
  Set `DATABASE_URL` (and `DATABASE_SSL=true`) and the discrete `DB_*` variables
  are ignored.
- `DEMO_ENABLED=true` in the backend sample turns on "Try the demo" locally.
  It is off unless set, so a deployment shows the demo only when asked to.
- The Google and Resend values in the sample are placeholders. They let the
  backend start, and signing in with a password works, but signing in with
  Google and sending email (invitations, password reset) fail until you put in
  your own keys.

## Contributing

`main` is protected — direct pushes are rejected. Branch off `main`, open a pull
request, and merge it with **Squash and merge** once the `Frontend`, `Backend`
and `Vercel` checks pass.

```bash
git checkout main && git pull
git checkout -b feat/short-description
git push -u origin feat/short-description
gh pr create
```

[`docs/workflow.md`](docs/workflow.md) has the full loop, the branch naming, what
CI runs, and the rules for changes that touch the database.

## Documentation

| Document                                                                           | Covers                                                 |
| :--------------------------------------------------------------------------------- | :----------------------------------------------------- |
| [`docs/architecture.md`](docs/architecture.md)                                     | System shape, request flow, where to start a task      |
| [`docs/business_architecture_docs.md`](docs/business_architecture_docs.md)         | Product definition, business rules and decisions       |
| [`docs/permission-model.md`](docs/permission-model.md)                             | Who may do what, and why                               |
| [`docs/workflow.md`](docs/workflow.md)                                             | Branching, pull requests, CI, database changes         |
| [`docs/known-issues.md`](docs/known-issues.md)                                     | What is wrong, unfinished or left out on purpose       |
| [`docs/next-steps.md`](docs/next-steps.md)                                         | What is proposed next, and the decisions still open    |

The backend serves Swagger at <http://localhost:3001/api/docs> when running.
It is off in production unless `ENABLE_SWAGGER=true` is set.

## Current Status

An independent personal repository, separate from the company project
WorkTrack started as. It has its own deployment, the live demo above, on
Vercel, Render and Neon, with test data only; there is no production
environment. What works today, the test coverage and the engineering state are
in [`docs/business_architecture_docs.md`](docs/business_architecture_docs.md)
§6; how the demo is deployed is in [`docs/workflow.md`](docs/workflow.md).
