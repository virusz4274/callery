# Admin Guide

Admin features live under `/admin` and require a user whose role is `admin`.

Both deployment types use Better Auth with MongoDB. Set `ADMIN_EMAILS` to bootstrap
admins after verified authentication, including email-verification completion.
Configure SMTP or Resend for deployed verification and recovery; `EMAIL_PROVIDER=none`
automatically verifies addresses for testing. Disabled or deleted profiles cannot
access product APIs through existing cookies, bearer sessions or limited sync tokens.

## Admin Routes

- `/admin`: dashboard, health checks, incidents, and cleanup actions
- `/admin/users`: user search and account mutations; **Employees** and invitations in company mode
- `/admin/users/[id]`: detailed user view with recordings and billing context
- `/admin/plans`: installation plans and verified Dodo offer publication
- `/admin/announcements`: system announcement management
- `/admin/settings`: shared platform settings
- `/admin/audit`: admin action log
- `/admin/recordings`: company-wide recording retrieval and employee exports when company mode is enabled
- `/admin/support`: saved managed support requests, delivery status and explicit delivery retries

## Support requests

On the managed service, **Admin → Support** lists saved requests even when email
is disabled or delivery fails. Open a request to read its message and review the
recipient, attempts and delivery status. **Queue email delivery** creates a new
delivery using the current support recipient, sender and provider. Active and
already-sent deliveries cannot be queued again. Retries are recorded in the
administration log without copying the support message into it.

Older pending, sending, failed and skipped requests are never emailed
automatically by an upgrade. Queue them explicitly after reviewing the request.
For unconfirmed delivery, acknowledge that retrying can send a duplicate. SMTP
cannot determine whether an email was accepted when the connection fails after
submission; these cases remain **Needs review** instead of blindly resending.
Newly queued delivery uses bounded automatic retries as described in
[scheduled jobs](cron-jobs.md).

## Dashboard

The dashboard is the operational overview for the platform. It currently surfaces:

- total users
- total recordings
- total storage used
- total transcription used
- live health for MongoDB and S3 storage, plus configuration status for the selected text AI and available transcription providers
- open external service incidents
- orphaned recording cleanup

Health checks ping MongoDB and check the configured S3 bucket with `HeadBucket`.
Text AI and transcription services report available configuration without making
paid provider calls. Use the provider dashboards to investigate live quota or
request failures.

## User Management

Outside company mode, admins can use `/admin/users` to:

- search users
- change roles
- disable or re-enable accounts
- soft-delete users
- restore soft-deleted users during the restore window
- edit storage and transcription allocations
- edit reported usage values

Soft deletion preserves restore state in the user document and defers final cleanup to the retention flow.
The restore window defaults to `30 days` and is controlled by `SOFT_DELETE_RESTORE_DAYS`.
Disabling or soft-deleting an account permanently revokes its existing sessions,
API tokens, connected applications, mobile upload credentials, and public share
links. Restoration keeps the archive and login identity, but requires a fresh
sign-in and newly created integration credentials or share links. If credential
cleanup fails, the account stays disabled until a retry succeeds.
In every deployment, the last active administrator cannot be disabled,
soft-deleted, or demoted. Configured bootstrap emails do not bypass this guard.

In company mode, the page provides invitations, role changes, **Remove access**,
and **Restore access**. Removal preserves company recordings and usage instead
of scheduling account erasure. Quota, plan, and usage-edit controls are hidden.
The last active administrator cannot be removed or demoted.

## User Detail View

`/admin/users/[id]` is the support-oriented drill-down view. It includes:

- profile details
- plan and usage information
- recording history
- payment history when Dodo billing is available

Use it when the table view is not enough to diagnose a customer issue.
Company mode shows employee usage and retained-access controls, with billing panels
hidden. Use **Company recordings** for playback, downloads, deletion, or exports.

## Company Archive

**Settings → Set up a small team** enables one self-hosted company archive with
billing disabled and working SMTP or Resend. Adoption requires a verified
administrator, retains existing recordings as company records, requires employee
invitations, and disables public sharing. It cannot be switched back here.
The admin navigation replaces **Plans** with **Company recordings** and labels
the user list **Employees**. See [setup and recovery](small-team-setup.md) before
adoption or retention changes.

## Plans

**Admin → Plans** manages installation templates and the published Dodo offer catalog separately. Templates define names, plan keys, allowances, features, and active status. Choose the onboarding default under **Admin → Settings**. Initialization inserts missing templates and preserves configured settings.

For managed sales, create the matching Dodo products. In the **Dodo catalog** panel, review the amounts, term lengths, allowances, usage rates, and product bindings before publishing. The app verifies the products against the configured business and mode. The current publication supplies public pricing and checkout. Paid accounts and accepted work keep their agreed terms.

Archiving a template affects its availability for plan assignment. Configure Dodo offers through the catalog to change what new purchases can select. Live collection also requires a reviewed launch record for the active publication. [Managed billing setup](billing.md)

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

Managed weights are read-only: Soniox 1×, Gemini 3× and ElevenLabs 5×, using
approved models. The settings action rejects multiplier edits in managed mode;
existing self-hosted overrides cannot change managed estimates or admission.
Managed onboarding must reference an active Free Trial plan. Self-hosted
onboarding may reference any existing active plan. Invalid defaults are rejected
when saving settings and creating a profile; existing entitlements are preserved.
Free Trial is granted once for 30 days with 10 weighted minutes and 100 MiB;
it does not renew with a calendar month or another login. Internal has no minute
quota and includes 1 TiB storage. Internal can be assigned to any user without
granting administrator permissions. Provider request, retry, and concurrency limits still apply to Internal grants.
Custom keeps assigned quotas, features and expiry. Trial, Internal and Custom
have no hidden provider-dollar budgets. Administrative assignment does not
resolve debt, disputes or uncertain financial settlement.

Use `processingPaused` to pause provider calls manually without marking customers
unpaid or starting media deletion. Check provider dashboards for cost/usage
alerts. Managed usage-rate changes use a scheduled Dodo catalog rollout with customer notice. Paid plan changes follow the supported checkout and renewal flow.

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
request releases its active execution slot after submission and keeps its
provider reservation until the result arrives, an administrator clears the review,
or the 24-hour wait ends. The recording remains available for explicit review.
For example, with a per-provider limit of two, two
outstanding Soniox requests can make the next Soniox request wait even when an
active processing slot is free.

| Deployment | Default active jobs | Default provider waits (total / provider / account) | Default Admin ceilings (active / each provider wait limit) |
| --- | --- | --- | --- |
| Self-hosted, billing disabled | 2 | 4 / 2 / 2 | 4 / 8 |
| Managed, billing enabled | 2 | 4 / 2 / 2 | 16 / 64 |

Administrative changes are audited, apply to new admissions without a rebuild,
and let existing work finish when capacity is reduced. Deployment operators can
change the upper bounds using the [deployment settings](managed-hosting.md#processing-capacity).
Lowering a deployment ceiling caps the effective value for new work while
preserving the saved setting. A higher ceiling lets Admin accept a higher
value. Use the provider dashboard to confirm the limits available to the
configured account before raising its outstanding request limit. The control
panel also shows work awaiting providers and outcomes needing review.

## Announcements

Announcements are system-wide notices shown in the app.

Each announcement supports:

- title
- message
- type: `info`, `warning`, `alert`, `success`
- active flag
- start date
- optional end date

Use them for maintenance windows, product notices, or urgent customer communication.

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

## Command-Line Checks

Inspect initialization state without changing the database:

```bash
pnpm db:init --dry-run
pnpm audit:prod
```

The dry-run reports missing installation templates and indexes, structural
conflicts, and local billing catalog configuration. Run `pnpm db:init` only when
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
5. Verify Dodo, transcription provider, webhook, or email configuration if the issue crosses an external boundary.
