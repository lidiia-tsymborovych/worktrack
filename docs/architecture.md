# WorkTrack Architecture

The shape of the system and where to start a task. The
[README](../README.md#documentation) lists every document; this page
deliberately does not repeat them.

## What the project is

A time-tracking application for one services company. It signs up, invites
users, defines projects and activities, and its employees log time against the
project/activity pairs they are assigned to. Managers and owners get wider
visibility over that data.

Everything is scoped to a **company** — the tenant root. Users, teams, projects,
activities and every time entry carry a `companyId`, and isolation is enforced
in the backend services on every query. The data model is therefore multi-tenant,
but a multi-company SaaS product is explicitly not a goal — see
[`business_architecture_docs.md`](./business_architecture_docs.md) §1.

## Shape

npm-workspaces monorepo. Locally both apps run on the machine and only
PostgreSQL runs in Docker Compose (`make dev`).

```text
worktrack/
├── apps/
│   ├── backend/    NestJS 12 · TypeORM 0.3 · PostgreSQL 16   :3001
│   └── frontend/   Next.js 16 · React 19 · Tailwind v4       :3000
├── docker-compose.dev.yml
├── Makefile
└── docs/
```

## Request flow

```text
Browser
  │
  ├─ page request ──► proxy.ts (Next middleware)
  │                     · refreshes expired access tokens transparently
  │                     · route guards, redirects to /login
  │                   └─► Server Component ──► getCurrentUser() ──► GET /users/me
  │
  └─ data request ──► apiClient (TanStack Query)
                        · retries once on 401 behind a single-flight refresh
                      └─► NestJS ──► AccessGuard ──► RolesGuard ──► service
                                                                      · tenant filter
                                                                      · role visibility
                                                                      · business rules
```

`AccessGuard` and `RolesGuard` run for every route, after the rate limit, so a
route needs a session unless it is marked `@Public()`.

On SIGTERM (a deploy or a restart) or SIGINT, `main.ts` shuts the backend down
cleanly: the cron jobs stop, the server takes no new connections and finishes
the requests in flight, the database pool closes, and the process exits with 0.
It exits on its own because Node, as PID 1 in the container, would ignore the
signal raised again. A request in flight has no time limit here; the host ends
the process after its own shutdown delay.

## Writes and transactions

A write whose rules depend on other rows (a person's working hours, a locked
month, a team's reach) runs in one transaction. Every read inside it goes
through that transaction's `EntityManager`, the `manager` argument the services
take, never through an injected repository: such a read waits for a second
connection while the transaction holds the first, and enough writes at once
leave the pool with none to give (the "many saves at once" spec in
`time-logs.service.spec.ts`). On that one connection the reads run one after
another, not in `Promise.all`. A request waits at most ten seconds for a free
connection (`connectTimeoutMS` in `apps/backend/src/config/database.options.ts`).

## Authentication

The code is in `apps/backend/src/auth/`. What a person may do (sign-in,
invitations, password rules) is in
[`business_architecture_docs.md`](./business_architecture_docs.md) §4
"Access"; this section is how it works.

**Tokens and sessions.** Signing in creates a row in `auth_sessions` and sets
two HTTP-only cookies. No token is ever in a response body.

| Cookie | Lives (default) | Carries | Accepted while |
| :--- | :--- | :--- | :--- |
| `access_token` | 15 minutes, `ACCESS_TOKEN_EXPIRES_IN` | user, company, role, session id | its session exists, the user is active and the company isn't suspended (`AccessStrategy`) |
| `refresh_token` | 30 days, `REFRESH_TOKEN_EXPIRES_IN` | user, company, session id | it matches the hash its session stores (`AuthService.refreshAccessToken`) |

The two tokens use different secrets, and the backend refuses to start when
they are equal. A session stores only an HMAC-SHA256 of its refresh token,
keyed by `REFRESH_TOKEN_HASH_SECRET` and the session id.

**Refresh rotation.** Every refresh issues a new refresh token and swaps the
stored hash in one conditional update (`SessionService.rotateRefreshHash`), so
of two refreshes at the same moment only one rotates. The other arrives with
the previous token: within `REFRESH_TOKEN_REUSE_GRACE_MS` (30 seconds) of the
rotation it gets a new access token only, and any other reuse of an old token
deletes the session as stolen.

**What ends sessions.** Sign out deletes the session, and sign out everywhere
every session of the person. Changing a password deletes the other sessions
and keeps the current one; a password reset deletes them all and starts a new
one; deactivating someone deletes all of theirs. `AuthCleanupService` removes
expired sessions, and used or expired Google sign-up, Google link and
password-reset tokens, every night at 03:00.

**Guards and limits.** Three guards run for the whole app, in this order: the
rate limit, `AccessGuard`, then `RolesGuard` with the route's `@Role(...)`.
`app.http.spec.ts` calls every route signed out and expects a 401 from all but
the `@Public()` ones (the Google link callback redirects to Settings instead);
`route-roles.spec.ts` holds the roles of every route.
Requests are limited to 100 a minute per session, or per client address
without one. Tighter limits a minute (`auth/rate-limit/`): sign-in, sign-up and
forgot-password 20 per client address and 5 per email; reset-password and
completing a Google link 20 per client address; a password change 5 per session
and 5 per account; refresh 20 and sending an invitation 20 per session.
Starting a demo is limited to 5 an hour per client address, and switching
person in one to 10 a minute per session.

**The demo.** With `DEMO_ENABLED=true`, the public `POST /demo` builds a demo
company and signs the visitor in as its owner; without it the route answers
404. It takes only a JSON request, so a form on another site can't swap a
visitor's session for a demo one. The company is the seed's story without its test-only cases
(`buildSeedData`, `apps/backend/src/demo/demo.service.ts`), counted from today
with this month and the three before it, and `companies.demo_expires_at` a day
ahead. Its people have addresses on `<key>.demo.worktrack.test` and no
password, so the demo is the only way in: `POST /demo/view-as` moves a demo
session to the company's owner, a manager (Sarah Whitman) or an employee (John
Davies). Routes marked `@NotInDemo` refuse a demo company: inviting, changing
or setting a password and linking Google; no reset email goes to a demo
address. A build runs in one transaction under an advisory lock: it deletes
the expired demo companies, then answers 503 when 30 are live. Expired ones are
also deleted every night at 03:30. Deleting removes the company's project
members first, as `project_users` points at the users with `NO ACTION`, then
the company, whose cascade takes the rest.

**Google.** Four OAuth flows, each with its own strategy, callback URL and
state cookie: sign-in, sign-up (the only one that may start a company),
linking from Settings, and accepting an invitation (in `invitations/`). Every
flow refuses an address Google hasn't verified. A callback signs in an account
already linked, or redirects to the frontend with a one-time token, to confirm
a link with the account's password or to name a new company, which a
`…/complete` route then uses. A failed callback returns to the page the flow
started from with `?error=<code>`, and the frontend turns the code into text
(`apps/frontend/lib/constants/auth-errors.ts`).

**One-time tokens.** Google sign-up and link tokens (`GOOGLE_TOKEN_EXPIRES_IN`,
5 minutes), password-reset tokens (`PASSWORD_RESET_TOKEN_EXPIRES_IN`, 15
minutes) and invitation tokens (7 days, `INVITATION_VALID_DAYS`) are random,
single-use and stored only as SHA-256 hashes. A wrong password is refused
before the token is touched, and the token is used up inside a transaction, so
a completion refused there (a password changed meanwhile, a missing name) rolls
back; either way the link still works.

**Passwords.** Hashed with scrypt
(`apps/backend/src/lib/utils/hash-password.util.ts`) and compared in constant
time (`PasswordService`). A hash takes about 128 MiB, so hashes run one at a
time and the rest wait. A flow that takes a one-time token checks it
before hashing, so a made-up token costs no hash, and hashes before its
transaction, which checks the token again as it uses it up; a hash inside a
transaction would hold its database connection while it waits.

**On the frontend.** The browser reaches the backend only on the frontend's
domain: data through `/api/backend/*` ([`workflow.md`](./workflow.md)), and a
refresh through the Next route `/api/auth/refresh`, which calls the backend
itself. So the cookies belong to the frontend. Three places renew an expired
access token: `apps/frontend/proxy.ts` before a page renders; `apiClient`
(`apps/frontend/lib/api/core/http-client.ts`) when a data request gets a 401,
with one shared refresh and one retry; and Link Google in Settings before it
leaves for Google, since that route is a page load. The session ends only on a
401 from the refresh, or from the retry after it; a throttled refresh or a
backend that can't be reached is an ordinary failed request. `basicClient`
never refreshes, so it is only for routes that need no session, such as
sign-in, sign-up and reset.

**When the backend is down or waking up.** `getCurrentUser()`
(`apps/frontend/lib/api/server/auth.ts`) answers signed out only on a 401, and
without asking when the browser has no session cookies, so a first visit never
waits on the backend. Any other failure, or no answer within ten seconds,
throws. `app/error.tsx` then asks `GET /health`, a public backend route that
answers 200 when the app and its database are up. If it answers, the failure
was a real error; if not, the page shows "WorkTrack is waking up" and checks
every five seconds for two minutes, opening the page as soon as the backend is
back. The session is kept throughout.

**Rules any change must keep.**

- Every token points to a live session, and its session, user and company
  belong together.
- Refresh tokens are rotated and stored only as session-bound hashes; one-time
  tokens are stored only as hashes.
- An inactive person or a suspended company can't sign in, refresh or use a
  session, and sign-in reveals that status only after a correct password.
- Linking Google needs a matching email (when signed in) or the account's
  password.
- The API accepts JSON bodies only, which keeps a form on another site from
  signing a browser in.

## Roles

`OWNER | MANAGER | EMPLOYEE`. Owners administer the company and own its
structure — who exists, which teams exist and who leads them. Managers run the
teams they were given and see the people in them. Employees log their own time.

The rule worth internalising: **write access to a time entry matches read
visibility** — owners company-wide, managers within the teams they lead, on
the days the person was in them, employees themselves. This is D9 in
[`business_architecture_docs.md`](./business_architecture_docs.md), and it is
enforced in `TimeLogsService`.

## Where to start for a given task

| Task | Read |
| :--- | :--- |
| Add or change an API endpoint | `apps/backend/src/<module>/` — the controller, then its service |
| Change who can see or do what | `TeamVisibilityService`, then whichever service calls it |
| Anything touching login or sessions | [Authentication](#authentication) above, then `apps/backend/src/auth/` |
| Build a screen | `apps/frontend/app/` — the route, then `app/components/shared` |
| Change colours or styling | `apps/frontend/app/globals.css` |
| Schema change | the entity, then `apps/backend/src/migrations/`; [`workflow.md`](./workflow.md) for getting it onto Neon |
| Get a change reviewed and merged | [`workflow.md`](./workflow.md) |

## Screens

The name a screen has in the app, its route under `apps/frontend/app/`, and
the folder under `app/components/` that holds it.

| In the app | Route | Components | Who |
| :--- | :--- | :--- | :--- |
| Team time | `/team` | `team` | owner, manager |
| Planning | `/planning` | `planning` | owner, manager |
| Reports | `/reports` | `reports` | owner, manager |
| Log my time | `/timesheet` | `timesheet` | everyone |
| Review my time | `/my-time` | `my-time` | everyone |
| Manage → People | `/admin/users` | `users` | owner, manager |
| Manage → Projects | `/admin/projects` | `projects` | owner, manager |
| Manage → Teams | `/admin/teams` | `teams` | owner |
| Manage → Activities | `/admin/activities` | `activities` | owner |
| Manage → Categories | `/admin/categories` | `categories` | owner |
| Manage → Periods | `/admin/periods` | `periods` | owner |
| Getting started | `/getting-started` | `onboarding` | everyone |
| Settings | `/settings` | `settings` | everyone |
| Setup wizard | `/onboarding` | `onboarding` | owner |

## Names that differ between the app and the code

- **Team time and Teams.** `/team` is the week of a manager's people; the
  Teams page, where the owner sets teams up, is `/admin/teams`.
- **Manage** is the menu group for every `/admin/*` page; **People** is
  `/admin/users`.
- **Working hours** are `Capacity` in the code (`UserCapacity`, the
  `capacity` module); the company's standard day is `CompanyStandardDay`.
- **A category** is `ActCategory`, in the `activity-categories` module.
- **Deactivate and Reactivate** are the `archive` and `unarchive` routes of a
  user.
- **`proxy.ts`** is what Next.js calls middleware: it runs before every page.
- **`components/ui`** holds the generic building blocks (button, dialog,
  input); **`app/components`** holds WorkTrack's own screens and the parts
  they share (`app/components/shared`).
- **`lib/constants/time-zones.generated.ts`** is written by
  `npm run generate:time-zones` in `apps/frontend`, never by hand.

## Current state

What the product does today, its test coverage and engineering state are in
[`business_architecture_docs.md`](./business_architecture_docs.md) §6. The
permission model, all of it enforced, is in
[`permission-model.md`](./permission-model.md).
