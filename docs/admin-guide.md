# Admin Guide

Admin features live under `/admin` and require a user whose role is `admin`.

Callery uses Better Auth with MongoDB. Set `ADMIN_EMAILS` to bootstrap
admins after verified authentication, including email-verification completion.
Configure SMTP or Resend for verification and password recovery. Managed hosting
and company email signup require verification. On a self-hosted test instance,
`EMAIL_PROVIDER=none` automatically verifies addresses and disables verification
resends and password resets. Disabled or deleted profiles cannot access product
APIs through existing cookies, bearer sessions or limited sync tokens.

## Admin Routes

- `/admin`: dashboard, health checks, incidents, and cleanup actions
- `/admin/users`: user search and account mutations; **Employees** and invitations in company mode
- `/admin/users/[id]`: detailed user view with recordings, plan, and usage information
- `/admin/plans`: installation plans
- `/admin/announcements`: system announcement management
- `/admin/settings`: shared platform settings
- `/admin/audit`: admin action log
- `/admin/recordings`: company-wide recording retrieval and employee exports when company mode is enabled

## Dashboard

The dashboard is the operational overview for the platform. It currently surfaces:

- total users
- total recordings
- total storage used
- weighted transcription counters summed across accounts. Each paid account resets on its own usage schedule.
- live health for MongoDB and S3 storage, plus configuration status for the selected text AI and available transcription providers
- open external service incidents
- orphaned recording cleanup

Health checks ping MongoDB and check the configured S3 bucket with `HeadBucket`.
Text AI and transcription services report available configuration without making
paid provider calls. Use the provider dashboards to investigate live quota or
request failures.

When administrator alerts are enabled for an incident, only active administrators
receive them. Escalation from degraded to down triggers an immediate alert. Repeated
reports at the same severity can send a reminder after the cooldown, normally 30 minutes.

## User Management

Outside company mode, admins can use `/admin/users` to:

- search users
- change roles
- disable or re-enable accounts
- soft-delete users
- restore soft-deleted users during the restore window
- edit storage and transcription allocations and reported usage for users without paid contracts
- apply a fixed allowance of 5 GiB and 60 minutes to those users

Soft deletion preserves restore state in the user document and defers final cleanup to the retention flow.
The restore window defaults to `30 days` and is controlled by `SOFT_DELETE_RESTORE_DAYS`.
Disabling or soft-deleting an account permanently revokes its existing sessions,
API tokens, connected applications, mobile upload credentials, and public share
links. Restoration keeps the archive and login identity, but requires a fresh
sign-in and newly created integration credentials or share links. If credential
cleanup fails, the account stays disabled until a retry succeeds.
In every deployment, the last active administrator cannot be disabled,
soft-deleted, or demoted. Configured bootstrap emails do not bypass this guard. Remove an address from `ADMIN_EMAILS` before demoting its administrator.

In company mode, the page provides invitations, role changes, **Remove access**,
and **Restore access**. Removal preserves company recordings and usage instead
of scheduling account erasure. Quota, plan, and usage-edit controls are hidden.
The last active administrator cannot be removed or demoted.

## User Detail View

`/admin/users/[id]` is the support-oriented drill-down view. It includes:

- profile details
- plan and usage information
- recording history

Company mode shows employee usage and retained-access controls. Use **Company
recordings** for playback, downloads, deletion, or exports.

## Company Archive

**Settings → Set up a small team** enables one self-hosted company archive with
billing disabled and working SMTP or Resend. Adoption requires a verified
administrator, retains existing recordings as company records, requires employee
invitations, and disables public sharing. It cannot be switched back here.
The admin navigation replaces **Plans** with **Company recordings** and labels
the user list **Employees**. See [setup and recovery](small-team-setup.md) before
adoption or retention changes.

## Plans

**Admin → Plans** manages installation templates, including their names,
allowances, features, and active status. Initialization inserts missing templates
and preserves configured settings. Choose an active template for new users under
**Admin → Settings**. To archive the current onboarding template, select a
different active template first. Plan keys are permanent so existing assignments
continue to resolve. Only `free-trial` can use the one-time trial interval.

## Global Settings

`/admin/settings` controls platform-wide behavior:

- `allowSignups`
- `maintenanceMode`
- `processingPaused` (optional audited manual pause; false by default)
- `defaultPlanId`
- self-hosted transcription multipliers for Soniox, ElevenLabs, Gemini, and Compatible server

Self-hosted multiplier controls show explicit stored overrides, falling back
to environment defaults when a value is absent. Fresh initialization omits
optional overrides. Values must be finite and positive; fractions such as
`0.25` are supported. Changes affect future jobs, preserving accepted receipts.

Managed installations display the effective weights for Soniox, ElevenLabs, and
Gemini as read-only values. Set them in `TRANSCRIPTION_PRICING_JSON` using
positive whole numbers for weighted 15-second billing blocks. The managed
defaults are Soniox 1×, ElevenLabs 2× and Gemini 2×. Callery rounds each
recording up to 15-second blocks before applying the weight. For example,
16 seconds at 2× uses 60 weighted seconds, shown as 1 min. Accepted work
keeps its original weight, including when enrichment resumes.

Both [initialization modes](setup-guide.md#initialize-the-database) start with
Free Trial on a fresh database. Managed billing requires it to stay active and
selected as the default. Self-hosted onboarding may reference any existing active plan. The app verifies
the default when saving settings or creating a profile. Existing profiles keep
their assigned plans.
Plan assignments and usage counters remain available for administration with
billing disabled. Upload and transcription admission bypass the plan's trial
deadline and allowances in that configuration. Provider request, retry, and
concurrency limits still apply. Set spend alerts in your provider's dashboard.
Use `processingPaused` to pause new provider calls.

These settings apply to every workspace on the instance.
If `system_settings` is missing, the page fails with an initialization message
instead of silently recreating defaults. Inspect with `pnpm db:init --dry-run`,
then run `pnpm db:init` to add missing data. Duplicate settings or conflicting
indexes are structural errors and require explicit correction. The initializer
does not overwrite customization or choose between duplicate documents.

## Processing capacity

Open **Admin → Settings → Processing capacity** and use **Active processing
jobs** to control how many recording jobs the installation runs at once.
Manual requests, auto-transcription, and approved batches share this capacity.
The dispatcher rotates among eligible accounts and gives idle slots to accounts
with more work. When transcription and search indexing both have eligible jobs,
the dispatcher gives each a turn within the same configured limit.

Use **Advanced provider limits** to control outstanding asynchronous requests
across the installation, per provider, and per account. An asynchronous
request releases its active execution slot after submission. It counts against
the provider limit until the result arrives, an administrator resolves the
review, or scheduled recovery processes the 24-hour timeout.
For example, with a per-provider limit of two, two
outstanding Soniox requests can make the next Soniox request wait even when an
active processing slot is free.

Self-hosted installations default to two active jobs and provider waits of four
total, two per provider, and two per account. The default Admin ceilings are four
active jobs and eight for each provider wait setting.

Administrative changes are audited, apply to new admissions without a rebuild,
and let existing work finish when capacity is reduced. Deployment operators can
change the upper bounds using the [deployment settings](setup-guide.md#transcription-and-background-jobs).
Lowering a deployment ceiling caps the effective value for new work while
preserving the saved setting. A higher ceiling lets Admin accept a higher
value. Use the provider dashboard to confirm the limits available to the
configured account before raising its outstanding request limit. The control
panel also shows work awaiting providers and outcomes needing review.

The same panel shows the count and oldest age for queued jobs and pending API
recording deletions. Each count displays **1,000+** above 1,000. Scheduled jobs
show the latest successful recording recovery and retention cleanup runs. On
Workers, upload and deletion recovery has its own status because it runs
separately from recording dispatch. The panel marks recovery overdue after
15 minutes and retention cleanup overdue after 26 hours
without a successful run. A newer failed run takes precedence and preserves the
last success timestamp. These checks report scheduler execution and storage
errors. Individual recording failures are still visible in the processing queue.
For a new installation showing **No run recorded**, check the configured
[scheduler](cron-jobs.md) after its first expected run.

### Review a provider result

Open **Provider outcomes needing review** in **Processing capacity**. Expand
**Request identifiers** to match the recording, account, job and attempt.

1. Check the provider dashboard. For an uncertain request, leave the review
   open until you can verify failure without delivery. A late callback can
   still complete the matching attempt.
2. If the panel reports empty text or a transcript over the processing limits,
   verify that Callery saved no usable transcript for **this attempt**. A
   previous transcript and its edits may still be visible.
3. Select the confirmation checkbox and **Confirm failure and release lock**.
   This releases any unused allowance reserved for the attempt and allows an
   explicit retry. The provider may charge again. For [batches](transcription-batches.md#usage-and-failures),
   the owner can now retry unfinished recordings.

The provider slot can be free while the recording remains locked and its
allowance stays reserved. Confirmation does not start another provider request.

## Announcements

Announcements are system-wide notices shown in the app.

Each announcement supports:

- title
- message
- type: `info`, `warning`, `alert`, `success`
- active flag
- start date
- optional end date

Visible workspaces check for changes every 30 seconds and when the tab becomes visible.
A dismissal applies to the current account and announcement version. Editing an
announcement makes the revised message visible again.

## Audit Logs

`/admin/audit` shows the `admin_logs` collection.

Entries capture:

- admin identity
- action name
- target type and target ID
- details payload
- timestamp

Actions from user, plan, announcement, settings, and incident workflows are recorded here.

## Incidents And Email Testing

The dashboard can also help resolve operational backlog.

Admins can:

- clear one external service incident
- clear all open external service incidents
- send a test notification email through the configured SMTP or Resend backend; a blank recipient uses the administrator's address

For missing verification or reset messages, check the provider's delivery
history and the app logs for `[auth] Email delivery failed`. Users can choose
**Resend verification email** after signup, after an unverified sign-in
attempt, or on the login page after an expired or invalid link. See
[signup and email recovery](setup-guide.md#signup-and-email-recovery).

## Command-Line Checks

Inspect initialization state without changing the database:

```bash
pnpm db:init --dry-run
pnpm audit:prod
```

The dry-run reports missing installation templates and indexes, preserved
settings, and structural conflicts. Run `pnpm db:init` only when
you intend to add missing installation data. `pnpm audit:prod` checks production
dependencies against the package registry; it does not inspect application data.

Use `/admin` for service health, `/admin/audit` for administrative changes, and
`/admin/users/[id]` for a specific account's plan, usage, and recording context.
The old ad-hoc scripts that dumped customer content or inserted fabricated
recordings have been retired. Development fixture tests use isolated databases
and storage; see the [setup guide](setup-guide.md).

## Recommended Admin Runbook

When something is wrong:

1. Open `/admin` and review service health and open incidents.
2. Check `/admin/audit` for recent platform-side changes.
3. Inspect the affected user in `/admin/users` or `/admin/users/[id]`.
4. Clear incidents only after you understand the root cause.
5. Verify the affected storage, transcription, webhook, or email configuration.
