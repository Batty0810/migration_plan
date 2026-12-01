# Phoenix POD migration dashboard

Web app for the Phoenix POD VMware-to-OpenStack migration. Account managers see every customer in the
migration plan, when each customer must be told (the notify-by date), when their VMs cut over, and the
migration steps. They book a meeting with each customer and an authorised Nymbis attendee to go
through the plan, mark it held and record notes.

- **Frontend:** static site in `web/` (Nymbis brand), published to GitHub Pages by `.github/workflows/pages.yml`.
- **Database:** Neon Postgres. Sign-in by Neon Auth; the browser reads and writes through the Neon Data API.
  Access is enforced in the database with Row Level Security (`db/migrations/002_access.sql`).
- **Data:** loaded from `Migration Plan.xlsx` by `scripts/import-plan.mjs`.

> Customer data lives only in Neon. The workbook and `.env.local` are git-ignored and must never be committed.

## Views

| View | What it's for |
| --- | --- |
| Dashboard | Customers, meetings booked and held, notices overdue or due soon; meetings against notice deadlines per week; progress per account manager; meetings per Nymbis attendee; VM cutovers per week. |
| Customers & meetings | Filter by account manager, meeting state, notice deadline, destination or type. Each customer shows its migration(s), dates, things to know, VMs and steps, and its meetings. Editors book and update meetings here. |
| Meeting calendar | Upcoming and past meetings by day, filterable by attendee and account manager. |
| Admin | People with access and their roles, Nymbis attendees, and the history of plan imports. Admin only. |

## Roles

Access is by approved list (`app_users`). Signing in without being on the list shows nothing.

| Role | Can |
| --- | --- |
| `admin` | Everything, plus manage people and attendees and export to Excel |
| `editor` | View, book and update meetings (account managers) |
| `viewer` | View only |

"Name in plan" links a person to their customers (it must match the *Nymbis account manager* (formerly *Vox account manager*) or *Comms contact*
in the plan), which turns on the **My customers** filter.

## Setup (once)

1. **Neon Auth and Data API.** In the Neon Console, open the project and branch, then enable **Auth** and
   the **Data API**. Copy the Auth URL and the Data API URL into `web/config.js`. In the Data API settings,
   set the allowed origin (CORS) to the GitHub Pages address.
2. **Local tools.** Node 20+. Put the database connection string in `.env.local`:
   ```
   DATABASE_URL=postgresql://...
   ADMIN_EMAIL=you@nymbis.cloud
   ADMIN_NAME=Your Name
   ADMIN_PLAN_NAME=Mr Your Name
   ```
   then `npm install`.
3. **Database.**
   ```
   npm run db:migrate   # tables, then access rules once Neon Auth is enabled
   npm run db:seed      # first admin (from .env.local) and the Nymbis attendee list
   ```
   After any migration, refresh the Data API schema cache (Neon console > Data API > **Refresh schema cache**).
   Neon's Data API does not pick up new tables or functions on its own, and the dashboard reports
   "Could not find the function ... in the schema cache" until you do.
4. **Users.** Add people on the dashboard's Admin tab. Each person either sets up their own account from the
   sign-in screen (*First time? Set up your account*, confirmed by a 6-digit code emailed by Neon Auth) or the
   admin creates their sign-in with a temporary password. Either way, data only shows once the email is
   confirmed **and** on the access list (`db/migrations/004_verified_email.sql`), because Neon Auth lets anyone
   sign up. *Forgot password?* on the sign-in screen resets by emailed code.
5. **Neon Auth domains.** In Neon Console > Auth > Configuration, add `https://batty0810.github.io` as a trusted domain.

## Updating the plan

When a new version of the migration plan comes out:

```
npm run import -- "C:\path\to\Migration Plan.xlsx"
```

The import matches rows on customer, destination and VM, so meetings, notes and test results entered in the
dashboard are kept. Rows that are no longer in the plan are hidden (flagged `in_plan = false`), not deleted.
The whole import runs in one transaction: if anything doesn't match, nothing changes.

## Running locally

Any static server works, for example:

```
npx serve web
```
