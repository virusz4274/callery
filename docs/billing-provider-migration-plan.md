# Billing simplification, provider independence, and Dodo Payments migration

Status: Core prepaid flows and provider routing pass local verification. Dodo acceptance and cutover have open items.\
Prepared: 2026-11-18\
Reviewed against implementation and provider documentation: 2026-11-19

## Objective

Simplify Callery's money flow while making its subscription entitlements, resource allowances, weighted usage, and prepaid wallet independent of Stripe. Payment providers collect money and supply verified payment outcomes through adapters.

Deliver this in two parts:

1. Simplify customer money handling, remove unnecessary expense/profitability controls from new work, decouple billing from Stripe, and establish provider-independent prepaid settlement.
2. Integrate Dodo Payments, migrate applicable accounts, and retire Stripe dependencies after legacy settlement completes.

## Implementation audit on 2026-11-19

| Part | Built and exercised locally | Work remaining |
| --- | --- | --- |
| 1. Prepaid accounting and provider separation | Confirmed payments grant access and monthly allowances. Weighted transcription and peak storage settle against the local ledger, with incremental USD 5 funding for extra usage. Checkout dispatch uses the saved provider and supports registered local handlers. An independent adapter exercised signed deliveries, subscription and renewal, wallet purchases, weighted usage, refunds and cancellation with disposable MongoDB. A managed Dodo-only deployment passed authenticated HTTP checks without Stripe credentials. | Retain scoped Stripe history, accepted metered work, and migration settlement until the existing obligations clear. Production provider configuration currently registers Dodo for local checkout and Stripe for legacy checkout. |
| 2. Dodo and migration | Dodo checkout, paid fulfillment, renewals, separate automatic funding, queued transcription and upload resume, renewal plan changes, and whole-deposit refunds gated by live acceptance. Test Mode supports operator partial returns and Lifetime conversion. The app sandbox diagnostic includes successful and failed renewals, manual retries, repeated automatic USD 5 purchases, partial returns, scheduled changes, replacement subscriptions, and fixed-amount immediate upgrades. A disposable database rehearsal recovered the interrupted wallet handoff. | Verify the flows with real Dodo Test Mode payments and signed webhooks. Review live support for Test Mode capabilities, publish approved live offers, and rehearse the actual source-to-destination handoff before moving any applicable cohort. |

- The transitive dependency tests cover pure billing modules, the runtime ledger, local usage settlement, transcription receipt admission and repair, account indexes, billing maintenance, usage statements, and payment-history projection. Historical receipt paths preserve the applicable provider and tariff. Rejected meter rows retain evidence while unrelated outbox rows and local settlement continue. [Dependency test](../src/lib/billing/provider-boundary.test.ts) [Transcription receipts](../src/lib/billing-runtime/transcription-receipt.ts) [Usage worker](../src/app/api/cron/process-usage/route.ts)
- Dodo Test Mode loads the legacy Stripe catalog only for an explicit, valid compatibility mapping when the Dodo offer publication is absent. Pricing and checkout share the verified offer snapshot. The worker reports `publication_required` while no eligible offer exists. A missing local provider connection stops checkout before any Stripe catalog read. [Offer routing](../src/lib/billing-runtime/customer-routing.ts) [Provider dispatch](../src/lib/billing-runtime/checkout-routing.ts)
- Manual wallet checkout and automatic funding accept scoped capabilities. The independent adapter used opaque payment and offer IDs and exercised duplicate delivery, cross-merchant isolation, paused or unavailable capabilities, and restoration after an interrupted refund response. [Local wallet checkout](../src/lib/billing-runtime/local-wallet-checkout.ts) [Independent provider lifecycle](../src/lib/billing-runtime/provider-lifecycle.integration.test.ts)
- An exact full refund observed before an automatic top-up posts releases its pending slot and preserves the original purchase caps and saved consent. A stale success cannot later add credit. The refund uses ordinary wallet reversal if the original credit already posted. The worker verifies the paid-through and request deadlines at the final submission write. An expired reservation releases its cap without starting a charge. [Automatic funding settlement](../src/lib/billing-runtime/automatic-topups.ts)
- Checkout, pricing, wallet and portal sessions, settlement, and worker startup share one local provider registration. Worker reconciliation, recovery, and closeout match the full saved provider, merchant, and mode. Storage and usage maintenance continue when a provider's connection is unavailable. The operator can report exhausted inbox deliveries and requeue the exact reviewed event for another bounded retry cycle with an audit trail. [Provider registration](../src/lib/billing-runtime/local-payment-providers.ts) [Billing worker](../src/lib/billing-runtime/billing-maintenance.ts) [Inbox replay command](../scripts/billing-event-replay.ts)
- The paginated customer statement shows purchases, usage deductions, released holds, and reversals. In-app alerts cover low credit, successful or failed automatic purchases, payment verification, purchase limits, verified overdue renewals, and migration status. Customer receipt links remain available through the reviewed portal. [Usage statement](../src/lib/billing-runtime/usage-statement.ts) [Billing alerts](../src/lib/billing-runtime/customer-billing-alerts.ts)
- Wallet mutations archive up to 64 settled records per pass, retaining exact payment IDs, historical statement rows, and late-reversal evidence for fully spent or refunded local lots. Open, refundable, or reserved credit and legacy Stripe grants remain in the active ledger. [Wallet archive](../src/lib/billing-runtime/account-ledger.ts)
- The operator refund command returns whole unused deposits. It also returns an approved portion of unused principal from a verified single-line, tax-free USD Dodo deposit in Test Mode. Taxed, multi-line, or otherwise unverified partial returns require review. Current daily and monthly automatic funding caps count credit principal when the charge is reserved in UTC. A separate cap on usage spending remains an open product choice. [Refund runbook](billing.md#dodo-test-mode-integration) [Automatic funding caps](../src/lib/billing/automatic-topup.ts)
- Discounted and zero-cash renewals can extend coverage when Dodo supplies a linked successful payment and a finalized paid invoice proving the exact unit price, discount, and service period. If the invoice has no payment record, the operator report verifies the scoped invoice and eligible credits or discount. Coverage still requires proof that it is a renewal of the saved subscription. [Local fulfillment](../src/lib/billing-runtime/fulfillment.ts) [Zero-cash report](../scripts/dodo-zero-cash-renewal.ts)
- The retired Stripe invoice operator verifies the archived merchant, mode, customer and subscription and settles linked journal entries for supported paid, void, or credited invoices. Ambiguous credits, payments or disputes stay in review. The operator records source evidence without changing the destination entitlement or wallet. [Retired invoice settlement](../scripts/settle-retired-stripe-invoice.ts)
- Local-prepaid erasure records settled status after the contract and accepted obligations clear. It requires authoritative terminal status, the last paid period, and renewal history across all payment statuses. A failed attempt needs evidence that the same invoice settled or was voided. A late renewal requires a verified full refund. Unused wallet principal and ambiguous payments stay in review, and new adverse evidence can reopen a closed record. Erasure retains minimal settlement evidence for delivered transcription. [Local account closeout](../src/lib/billing-runtime/local-account-closeout.ts)
- Single and bulk recording deletion and recovery archive purges preserve a delivered transcription's unsettled receipt through a revision check. Archive purge requires terminal subscription and payment evidence when recovery is based on an ended local contract. A billing lease and exact recording IDs fence concurrent workers and restored service. [Recording deletion](../src/lib/db/recordings/write.ts) [Recovery archive purge](../src/lib/billing-runtime/archive-recovery.ts) [Financial receipt retention](../src/lib/billing-runtime/erased-usage-delivery.ts)
- The replacement subscription flow opens fresh Dodo checkout for an eligible account after the former subscription has ended. It requires a verified non-overlapping new paid period and retains wallet value, earlier usage, and the old contract history. A fully refunded early renewal can clear source closure once its saved payment and dates match a fresh refund lookup, the terminal subscription still reports the original boundary, and the remaining payment history clears. Unresolved, partially refunded, or conflicting renewal evidence stays in review. Verify the complete cancellation and replacement flow in Dodo Test Mode, including late source invoice and payment outcomes. [Replacement checkout](../src/lib/billing-runtime/replacement-subscription.ts) [Source closure verification](../src/lib/billing-runtime/subscription-closure-proof.ts)
- Initial and replacement subscriptions require proof of a full monthly or annual paid term, including UTC month-end and leap-year boundaries. Conflicting provider dates, cadence, or reported proration go to review. Delayed reconciliation can apply an independently verified original term after the provider advances to a later one. The verified period-end cancellation state preserves paid service, and payment replay preserves later cancellation changes. [Purchase verification](../src/lib/billing/purchases.ts) [Independent provider lifecycle](../src/lib/billing-runtime/provider-lifecycle.integration.test.ts)
- An ordinary full-price renewal must match the exact next monthly or annual period on the saved billing calendar. Conflicting evidence preserves the existing paid-through date and goes to reconciliation. A payment received early stays staged against its exact scoped payment and next period while current coverage and allowance remain in effect. At the boundary, the worker rechecks the payment and reversals before extending access. Refunding the staged payment preserves current paid service. [Renewal fulfillment](../src/lib/billing-runtime/fulfillment.ts) [Worker verification](../src/lib/billing-runtime/reconciliation.ts)
- Paid immediate upgrades, recurring-to-Lifetime conversion, annual-related plan switches, and app-confirmed manual renewal retries are Test Mode capabilities. Paid immediate upgrades also require observed evidence for the exact hosted total, manual collection, deadline and void, linked cash settlement, and switching without a second charge. The sandbox diagnostic checks a portal session against the authenticated fixture and its paid subscription. Actual portal controls, checkout, renewals, manual and automatic funding, and signed deliveries still require Test Mode acceptance. [Dodo Test Mode runbook](billing.md#dodo-test-mode-integration)
- The Stripe handoff uses fresh Dodo checkout after verified source cancellation and final settlement. Existing Stripe Lifetime ownership has a no-charge operator handoff for verified direct paid purchases and supported positive-cash invoice conversions. Zero-payment or ambiguous conversions and exceptional outstanding source debt or credits stay in review. [Migration runbook](billing.md#live-dodo-readiness)

Local verification passed 1,497 default tests, 1,144 focused tests with disposable MongoDB, and 157 release tests. The default and focused runs skipped 74 and 6 cases, respectively. Type and lint checks passed. Isolated builds covered Next.js managed, Next.js self-hosted, and vinext. In the managed Dodo-only test, an admin rejects a mismatched offer and publishes a matching offer in Chromium. The worker reconciles subscription checkout against that publication, wallet funding, refunds, and an early renewal. The paid app accepts and replays a real WAV upload with one stored object, one included-storage increment, and zero wallet charge. Chromium verifies the storage meter, 2 GiB and 60 weighted minutes, the wallet statement, and separate overage and automatic funding consent. The driver settles two USD 5 automatic top-ups with weighted usage between collections and verifies the USD 10 UTC spending caps and mandate revocation. Pending, confirmed, and refunded early renewals preserve the current paid term, allowance, usage, and wallet. Cancellation keeps the same paid-through date. Authenticated requests verify purchase isolation across two customers. The local app run uses an offline Dodo fixture and a loopback S3 emulator. The CI driver uses its existing disposable MinIO service. Three additional team integration cases failed in both the worktree and the unchanged baseline.

The second customer in the managed smoke has an expired paid term. The app rejects new top-ups and overage. After signed terminal processing, Chromium shows the restart offer without opening a purchase. A separate MongoDB test completes one replacement after a fully refunded early renewal and verifies the preserved wallet, usage, and old payment evidence. [Terminal smoke](../scripts/ci-dodo-terminal-smoke.mjs) [Replacement integration](../src/lib/billing-runtime/replacement-subscription.test.ts)

A MongoDB integration sends a signed ElevenLabs callback through its route after the original paid coverage ends. New transcription admission pauses. The accepted job spends its held overage once in its original period and preserves the transcript for enrichment. Stale and repeated callbacks leave the balance unchanged, and the local account emits no Stripe meter event. [Signed callback integration](../src/lib/webhooks/transcription-prepaid-callback.integration.test.ts)

The billing runbook includes a read-only Test Mode preflight for the exact three products and the isolated app's enabled webhook endpoint. Local payment fixtures exercise the app's handling of provider-shaped responses and failures. Provider acceptance also requires a hosted Test Mode payment and automatic signed delivery to the isolated HTTPS deployment. The live rollout and customer migration remain pending. [Billing runbook](billing.md#dodo-test-mode-integration)

## Target customer experience

1. The customer pays for a subscription in advance.
2. Confirmed payment activates the purchased service period and its included storage capacity and weighted transcription minutes.
3. Included allowance is consumed first.
4. Additional usage requires explicit overage consent and sufficient prepaid wallet credit.
5. The customer purchases credit manually or explicitly authorizes automatic top-ups with spending limits.
6. Callery reserves allowance and funds before accepting chargeable work, then settles the actual usage and releases unused reservations.

### Incremental overage example

With a USD 5 automatic top-up amount:

```text
Included allowance exhausted
  -> Collect USD 5 and confirm payment
  -> Credit the usage wallet once
  -> Reserve and deduct chargeable usage locally
  -> Collect the next USD 5 when more funding is needed
  -> Pause unfunded work if payment fails or a limit is reached
```

The first block is paid before it is consumed. Charging only after USD 5 of usage has already been consumed would introduce postpaid exposure and is outside the default model.

Keep these settings distinct:

| Setting | Meaning | Example |
| --- | --- | --- |
| Top-up amount | Credit purchased per successful payment | USD 5 |
| Low-balance threshold | When an authorized automatic purchase may start | USD 1 available |
| Automatic purchase limits | Maximum automatic purchases per day/month, including pending purchases | USD 20/month |
| Optional usage-spending cap | Maximum chargeable usage accepted during a defined window, including reservations | USD 15/month |

A customer choosing USD 5 top-ups has not consented to unlimited repeated charges. A low-balance threshold is an early funding trigger; admission must still check whether the next operation is fully funded.

## Money flow and limits of responsibility

The purpose of billing protection is to prevent unpaid retail usage, duplicate collection, and spending beyond customer authorization. The application does not guarantee a profit on every recording or allocate each customer's payments into budgets for Callery's business expenses.

This simplification is a required part of Part 1, delivered alongside provider separation. Do not defer it until after Dodo integration or recreate the existing expense engine inside the new billing core.

### Subscription purchase and included resources

- Confirmed subscription payment purchases service for a defined interval, with the published included storage capacity and weighted transcription allowance.
- Store payment/coverage evidence and track resource consumption. The subscription amount does not become a usage-wallet deposit, a per-user AI budget, or a pool of spendable operating cash that admission must protect.
- Included work reserves resource units only. No purchased wallet credit, known provider cost, processing-fee attribution, or available operating reserve is required for work fully covered by the paid plan.
- Annual paid coverage, trial grants, Internal access, and Lifetime ownership retain their respective resource rules. Lifetime has no implied recurring allowance or requirement to fund a lifetime-hosting reserve before access is granted.

### Extra usage and prepaid purchases

- A successful manual or authorized automatic purchase creates the promised usage credit exactly once.
- Published retail rates determine the amount reserved and deducted for extra transcription and storage. Customer debit is independent of Callery's actual provider expense.
- Reserve chargeable retail value before starting work, settle delivered usage, and release unused holds. A successful transcript remains chargeable if its bundled enrichment later fails; an enrichment retry does not create another audio debit.
- One customer usage ledger coordinates all funding sources and deductions; separate payment records explain collections, refunds, and reversals. Do not create a second spendable balance in a payment provider.
- Pending settlement, refund holds, concurrency controls, and small rounding holds protect real customer value. They are not provider-expense budgets.

### Business expenses and monitoring

- AI services, storage, hosting, and payment-provider fees are Callery's expenses. They can inform pricing and operational decisions without becoming per-customer spending gates.
- If a payment promises USD 5 of wallet value, the wallet receives USD 5 after verified fulfillment. Record any actual collection fee separately when available; do not silently subtract it from the promised balance. Taxes or explicitly disclosed purchase charges remain distinct from purchased credit.
- Missing, changed, or expired expense estimates must not block checkout, catalog publication, paid included work, prepaid usage, refunds under the published policy, or bundled features.
- Keep operational measurements such as duration, storage bytes, tokens, attempts, failures, and latency. Unknown dollar costs remain unknown; do not claim an estimated cost is an actual provider invoice.
- Existing provider dashboards, operational alerts, bounded workloads, and the manual processing pause are sufficient for this scope. Do not build a replacement in-app profit report, expense wallet, cost-attestation workflow, or automatic per-user margin enforcement system.

### Plan changes, refunds, and customer credit

- Apply the explicit commercial policy for unused service, plan changes, purchased usage credit, and refunds. New quotes must not deduct estimated AI costs, historical storage costs, fees, recovery reserves, or a desired margin from otherwise valid unused-service credit.
- Preserve ordinary plan proration, paid-source proof, and protection against issuing the same service credit twice. Plan-change credit does not become usage-wallet credit.
- Preserve already accepted historical terms through an isolated compatibility path. Unaccepted stale quotes are refreshed under the current policy; historical records are not rewritten to fabricate a different agreement.
- Reconcile unused wallet value, spent value, live reservations, prior refunds, and actual payment reversals when refunding. Retain the required payment evidence without turning Callery's expense attribution into a customer refund condition.
- Settle the remaining commercial-policy choices in one pass during implementation using existing published terms as the baseline. Do not silently change prices, add refund deductions, introduce credit expiry, or add new fees as part of simplification.

### Admission rules that remain

New work requires eligible account access, valid entitlement/paid coverage where applicable, enough included resource units or consented prepaid retail credit, and the ordinary execution limits. Retain provider configuration checks, file/duration/token/output limits, rate/concurrency limits, bounded retries, explicit manual pause, and real payment/debt/dispute restrictions.

No admission decision may depend on minimum profit, a provider-expense reservation, a customer's share of operating cash, expired cost evidence, or a fee-amortization budget. A manual pause, operational failure, or cost-only review does not authorize customer nonpayment recovery or media deletion.

## Current implementation findings

The existing application already collects subscription payments in advance and implements a local prepaid wallet, retail reservations, paid-service proof, and automatic top-up settings. Reuse those mechanisms rather than replacing the accounting system wholesale.

Stripe currently participates in more than payment collection:

- Usage tariffs contain Stripe Price IDs, meter IDs, and event names.
- Some processing eligibility checks require verified Stripe subscription meter items.
- Top-up fulfillment creates both a Stripe Billing Credit Grant and local wallet credit.
- Usage settlement and rounding are reconciled against Stripe metered invoices.
- Plan changes, schedules, catalog publication, financial recovery, and application routes expose Stripe-specific concepts.

Relevant starting points:

- [Current billing behavior](billing.md)
- [Ledger and reservations](../src/lib/stripe/ledger.ts)
- [Billing types and metering eligibility](../src/lib/stripe/billing-types.ts)
- [Managed provider weights and units](../src/lib/stripe/catalog.ts)
- [Usage tariffs and precision](../src/lib/stripe/usage-tariff.ts)
- [Prepaid top-ups](../src/lib/stripe/prepaid-topup.ts)
- [User billing fields](../src/lib/db/types/user.ts)
- [Billing actions in the UI](../src/components/settings/billing/use-billing-actions.ts)
- [Usage reconciliation cron](../src/app/api/cron/process-usage/route.ts)
- [Catalog publication and acceptance](../src/lib/stripe/catalog-bundle.ts)
- [Stripe-specific live launch gate](../src/lib/stripe/launch-gate.ts)
- [Restricted customer portal](../src/lib/stripe/portal.ts)
- [Scheduled price notices](../src/lib/stripe/usage-price-rollout.ts)
- [Website pricing export](../src/lib/website-pricing-server.ts)

Published catalog snapshots, rather than installation examples, determine actual customer offers. This migration must not silently change prices or allowances.

The existing simplified flow already removed some older expense restrictions, while the repository retains cost-policy, operating-reserve, cost-capped plan-credit, and historical expense-recovery code. Inventory actual call paths and version guards before classifying or deleting helpers. Preserve current retail safeguards and genuine historical obligations; do not assume every cost-related function remains active for new customers.

Scope remains managed individual accounts. Preserve the existing self-hosted organization model; this work does not add organization subscriptions, seats, or shared team wallets.

## Part 1 — Simplify money handling and decouple billing from Stripe

### 1.1 Establish the accounting baseline

Tasks:

- Inventory subscriptions, Lifetime ownership, paid-through dates, wallet funding lots, reservations, usage periods, pending payments, invoices, grants, and undelivered meter events.
- Identify direct Stripe dependencies in access checks, uploads, transcription, callbacks, account deletion, admin tools, catalog publication, and background jobs.
- Classify money-related paths as current customer retail accounting, payment verification/reversal handling, operational observations, accepted historical compatibility, or removable expense/profitability machinery. Record reachability and version guards; document behavior already simplified so the refactor preserves it.
- Document existing invariants and capture meaningful regression coverage before moving implementation.
- Define separate billing-engine versions for legacy metered settlement and local prepaid settlement.
- Store settlement-engine ownership on each accepted usage receipt, reservation, payment operation, and period as applicable. An account's current default engine must not reinterpret an older in-flight operation.
- Provide a read-only migration dry run that reports discrepancies without changing financial records.

Deliverable: an accounting inventory, dependency map, and documented invariants against which the refactor can be checked.

### 1.2 Extract a provider-neutral billing core

Create a dedicated `src/lib/billing/` area, with final module boundaries chosen during implementation.

| Responsibility | Owned by Callery |
| --- | --- |
| Catalog | Plan keys, allowances, units, retail rates, immutable pricing versions |
| Entitlements | Purchased access, paid service intervals, Lifetime ownership, administrative grants |
| Usage | Weighted audio, storage peaks, monthly usage windows, immutable receipts |
| Wallet | Funding lots, reservations, deductions, releases, reversals |
| Policy | Overage consent, automatic top-up settings, spending caps |
| Operations | Payment fulfillment, plan changes, reconciliation, recovery |

Tasks:

- Extract reusable domain logic from `src/lib/stripe/` in small, behavior-preserving changes.
- Remove Stripe SDK types and provider API calls from the billing core.
- Separate payment-provider identity from transcription-provider identity. Use distinct types and fields for payment providers versus Soniox/Gemini/ElevenLabs; existing AI-attempt `provider` fields must not be interpreted as payment routing.
- Give tariffs internal identities; provider Price IDs, meter IDs, and event names become optional adapter mappings.
- Preserve immutable historical snapshots and accepted-operation terms.
- Keep provider costs and processor fees distinct from customer retail balances; do not reintroduce legacy expense-budget admission rules.
- Make optional expense observations unable to fail a successful retail settlement. Preserve their provenance separately from customer funding and do not require expense fields in new usage receipts, retail reservations, paid coverage, or wallet admission.

Required module disposition:

| Existing implementation | Required destination/responsibility |
| --- | --- |
| `ledger.ts`, `usage-tariff.ts`, `catalog.ts`, `usage-presentation.ts` | Provider-neutral quantities, retail accounting, tariff snapshots, and presentation; extract remote meter metadata |
| `entitlement-source.ts`, `funding-source.ts`, `financial-review.ts`, `billing-lock.ts`, `billing-errors.ts` | Shared billing policies, locks, reviews, and errors; no dependency on a Stripe adapter |
| `transcription-receipt.ts`, `execution-policy.ts`, receipt repair and AI execution helpers | Application processing and retail usage orchestration; do not move them into a payment adapter simply because they currently live under `stripe/` |
| `catalog-bundle.ts`, `catalog-publication.ts`, discovery/review, `launch-gate.ts` | Internal commercial catalog and publication services, with separate provider-binding validation and scoped acceptance evidence |
| `checkout.ts`, `prepaid-topup.ts`, `plan-change.ts`, `lifetime.ts`, `paid-base-service.ts` | Shared operation/fulfillment policy separated from provider checkout, quote, payment-proof, and contract API implementations |
| `sync.ts`, `reconcile.ts`, `recovery.ts`, `financial-settlement.ts`, `database.ts` | Shared reconciliation/lifecycle/index orchestration with provider-scoped readers and settlement handlers |
| `usage-queue.ts`, `metering.ts`, `meter-errors.ts`, `grant-prices.ts`, grant transfer, legacy invoice reconciliation | Explicit legacy Stripe-metering adapter; never required by new local-prepaid processing |
| `stripe.ts`, `objects.ts`, Stripe webhook parsing, credit-note parsing, remote schedules/portal and SDK request builders | Stripe adapter implementation only |
| `http.ts`, `checkout-http.ts`, application API routes and server actions | Transport/application boundary using neutral services and errors, rather than importing business policy from an adapter |
| `economics.ts`, `cost-schedule.ts`, `processing-cost-bound.ts`, `provider-costs.ts`, `plan-credit-economics.ts`, legacy expense helpers | Classify callers first; delete unused expense-control paths, isolate required historical interpretation, and keep only optional operational observations outside new retail admission |

Existing mixed modules should be split by responsibility rather than moved unchanged behind a new directory name. Historical expense-only helpers may remain isolated and readable for old receipts; do not make their existence a dependency of the new engine.

Catalog separation is required in Part 1:

- Publish immutable internal offer/tariff versions containing commercial terms and resource policy without requiring any remote meter or usage Price object.
- Store provider bindings separately, keyed by internal offer/version, payment provider, merchant account, environment, and binding revision. The same internal offer must support a Stripe binding and a future Dodo binding concurrently.
- Separate the active commercial catalog from the default provider for new purchases. Changing a binding or default provider must not republish commercial terms, trigger price-change notices, change an accepted tariff hash, or alter existing contract routing.
- Validate remote collection terms through the selected adapter before enabling purchase of a binding. Importing provider products may populate a draft, but provider metadata is not the only authoring path for included allowances or local retail usage rates.
- Keep historical bindings resolvable after an offer, mapping, or provider product is retired. The current singleton Stripe-bound catalog pointer must not make old Stripe customers unresolvable when a new provider is enabled.

### 1.3 Introduce provider adapters and external references

Define a narrow payment-provider interface for:

- Subscription and one-time checkout creation.
- Authoritative payment and subscription retrieval.
- Plan-change previews and execution.
- Scheduled downgrades and cancellation.
- Reusable payment authorization and authorized automatic top-ups.
- Receipts, refunds, customer billing management, and reconciliation.
- Webhook verification and translation into internal billing events.

Implement Stripe behind this interface first. Represent optional provider capabilities explicitly so unsupported operations cannot silently fall back to different financial behavior.

The interface must use Callery request/result types, not renamed Stripe resource types:

- Define internal identities for billing accounts, contracts, offers, operations, purchase allocations, service coverage, and funding authorization. External references are opaque, typed by resource kind, and carry provider/account/environment context; no shared validator assumes `cus_`, `sub_`, `price_`, or `acct_` prefixes.
- Model service proof using verified coverage and payment/allocation references. An invoice ID, recurring usage subscription, expanded Charge object, Billing Credit Grant, or subscription schedule cannot be mandatory proof for every provider or Lifetime purchase.
- Return explicit outcomes such as redirect required, pending, action required, succeeded, canceled, or uncertain, together with internal operation identity and verified references. Preserve provider-specific status/payload only as adapter evidence, not a shared status enum modeled on Stripe.
- Normalize capability and error results, including unsupported operation, decline, authentication required, configuration unavailable, throttling, and uncertain transport outcome. Keep customer-facing responses independent of Stripe exception classes and HTTP response formats.
- Make operation requests serializable and recoverable. Existing `PendingCheckout.params`, Lifetime setup params, automatic top-up params, and plan-change snapshots currently persist Stripe SDK shapes; move those into versioned adapter-owned checkpoints while the core stores a neutral purchase intent. Old checkpoints must still resume with their original adapter.
- Build adapters at a server-side composition boundary. Core modules define interfaces and cannot import a concrete adapter or registry; application services receive the selected adapter as a dependency. Keep raw provider payloads and secret-bearing diagnostics out of client bundles and public DTOs.

Record external references with their provider, merchant account, environment, and object identity. Route each existing contract and in-flight operation through its recorded provider. A global default-provider switch must not move existing customers or rebill them.

Keep provider-specific webhook endpoints and payload handling in their adapters.

### 1.4 Separate paid access from provider metering

Replace meter-based eligibility with provider-neutral evidence that:

- The account has the relevant entitlement.
- Confirmed payment covers the service date.
- Included allowance or sufficient prepaid funds are available.
- Applicable account restrictions permit the operation.

Rules:

- A checkout redirect, active subscription status, or successful API response alone does not grant paid resources.
- Each verified payment grants its paid service interval and associated allowances exactly once.
- Fulfillment validates the approved offer and line roles, service dates, quantity, currency, discounts, and amount allocation against the durable purchase intent. Metadata or an account-wide payment total alone cannot establish which resources were purchased. Reject unsupported bundled carts; if a supported payment covers multiple purposes, retain one payment receipt with non-overlapping line allocations.
- Renewal failure does not open a new paid allowance window.
- Scheduled cancellation preserves already purchased service through its paid-through date. A scheduled cancellation flag must not be interpreted as immediate expiry.
- Distinguish payment collection, service coverage, and resource-window state. A late renewal applies to its verified service interval, rather than granting a fresh allowance from webhook arrival time.
- Annual purchases retain monthly allowance windows covered by the verified annual payment; do not grant twelve months of consumable minutes immediately.
- Trial, Internal, Custom, administrator-granted, and billing-disabled self-hosted behavior remain distinct.
- Lifetime ownership remains permanent purchase evidence, independent of a recurring meter subscription. Its usage remains separately prepaid under its applicable tariff.
- Lifetime owners can fund and use the wallet manually without a recurring base subscription or automatic-payment mandate. Present automatic-funding authorization as optional, and replace the old usage-subscription cancellation/resume experience with explicit usage-access and funding controls that preserve ownership.
- Reuse locally verified service proof within its valid interval, subject to known reversals/restrictions. A provider outage, missing configuration, webhook delay, or synchronization uncertainty must not fabricate nonpayment, extend paid coverage, or start the recovery/deletion clock. At an unproved renewal boundary, pause new work with a retryable synchronization state.

### 1.5 Preserve weighted transcription accounting

Keep the current physical calculation:

```text
weighted blocks = ceil(verified audio seconds / 15) × provider weight
weighted minutes = weighted blocks / 4
```

Current configured weights:

| Provider | Weight | Allowance consumed by 10 actual minutes |
| --- | --- | --- |
| Soniox | 1× | 10 weighted minutes |
| Gemini | 3× | 30 weighted minutes |
| ElevenLabs | 5× | 50 weighted minutes |

Tasks and invariants:

- Move provider/model weights and unit calculations into the billing core.
- Freeze provider/model, weight, tariff, period, included allocation, and chargeable quantity when work is accepted.
- Consume included allowance first and reserve only the chargeable remainder from the wallet.
- Preserve atomic reservations and acceptance ordering across concurrent recordings.
- Release a failed operation's unused reservation without repricing another accepted recording.
- Preserve existing positive-overage recording minimums; minimum charges must not consume extra included allowance.
- Reuse saved transcripts and receipts for enrichment retries; they must not create duplicate audio usage.
- Settle successful audio when the canonical transcript is durably accepted, even if summary, transliteration, or embedding later fails. Release retail reservations only for work confirmed not delivered; distinguish partial delivery from a wholly failed transcription.
- Preserve provider duration, file size, and execution limits independently of payment collection.
- Route UI requests, integration/API uploads, automatic processing, batch submissions, and explicit retranscription through the same admission and receipt rules. A batch retry reuses accepted item identities and must not replay successful work or top-ups; a separately requested new transcription is a new chargeable attempt.
- An accepted job that finishes after a renewal, downgrade, cancellation, or migration settles against its original reservation and tariff. Reservation expiry alone must not release funds while provider execution is still running or its outcome is uncertain; reconcile execution before releasing them.

### 1.6 Make the local wallet authoritative for prepaid settlement

For the new billing-engine version:

- Verify the payment's customer, purpose, currency, purchased credit amount, and successful status before funding the wallet.
- Create one funding receipt per economic payment, even if several webhook types describe it.
- Reserve funds before admission and deduct earned usage locally on settlement.
- Do not generate a second collectible provider meter charge for that same usage.
- Keep subscription purchases, plan-change credits, promotional grants, and usage deposits distinct.
- Treat unused prepaid deposits as customer liabilities until consumed or otherwise resolved under policy.
- Preserve precise decimal/integer arithmetic and define local rounding/finalization independently of provider invoices.
- Preserve fractional value across deductions; do not round each operation into an extra cent.
- Document the fixed precision, accumulation boundary, final rounding rule, and treatment of residual fractions when an account closes or changes engine. At finalization, any additional debit must fit a previously held rounding reserve; it must not create an unfunded overrun.
- Preserve funding provenance and distinguish purchased credit from promotional credit, provider account credits, and subscription-scoped proration credits. A discounted or credit-covered payment cannot mint the same value into multiple balances.
- Handle refunds and disputes through traceable reversals against original funding lots. Already consumed funds require explicit debt/review handling rather than fabricated available credit.
- For an application-initiated refund, reserve the refundable unspent principal before the remote request so it cannot be spent concurrently. A refund failure releases that hold only after authoritative failure; an uncertain refund retains it for reconciliation. Externally initiated refunds/disputes reconcile against live reservations and may require a financial restriction rather than a negative spendable wallet.
- Remove new-model reliance on Stripe Credit Grants, grant scope transfers, meter delivery, and invoice-based wallet rounding.

Retain legacy invoice and grant reconciliation until all affected historical periods and payments are resolved.

Accounting invariants for both engines during coexistence:

- Available wallet value subtracts settled usage, live usage reservations, pending refund holds, and applicable rounding holds from net recognized funding, counting each amount once even if a hold includes its rounding component. Use one shared account admission balance; never expose the same funds to separate Stripe and Dodo spending pools.
- Finalizing a reservation moves value from reserved to spent, rather than deducting it a second time. Releasing a reservation makes only its still-held value available.
- Old-engine settlement and new-engine admission must coordinate through the same revision/fencing authority. Either retain an old reservation until settlement or perform an explicit, receipted ownership transfer; never briefly expose the held funds as available during cutover.

### 1.7 Preserve storage accounting

Included storage is retained capacity, not a consumable allowance of uploaded GB.

Preserve the existing initial policy:

- Measure storage in bytes, present GiB consistently, and use the existing milliGiB accounting units.
- Charge the period's peak above included capacity.
- Reserve the incremental charge before accepting an upload, including concurrent upload reservations.
- Charge only additional peak units; replaying a cumulative measurement must not charge the full peak again.
- Deletion does not reverse an already incurred period peak charge.
- At the next usage boundary, retained excess storage requires funding again.
- Create exactly one retained-storage baseline per period, using that period's allowance and tariff.
- Failed storage funding follows the existing applicable recovery policy; do not immediately delete media.

Changing to GB-month, daily proration, or another storage pricing model is a separate product decision.

### 1.8 Generalize top-ups and spending controls

Extract the existing top-up orchestration while preserving explicit consent and durable payment attempts.

Tasks:

- Support manual top-ups and automatic purchases independently of the provider.
- Keep automatic top-ups disabled until the customer explicitly authorizes amount, threshold, and purchase limits.
- Define spending-window boundaries and display them clearly.
- Count pending and uncertain purchases against automatic purchase limits.
- Coordinate funding attempts per account so concurrent jobs cannot create duplicate top-ups.
- Check both the low-balance trigger and the full funding requirement of the next operation.
- If an operation needs more than one USD 5 block, obtain sufficient confirmed funding within the customer's limits before starting it. Respect provider pacing limits; queue or request a larger manual purchase when necessary.
- Pause unfunded work on failed, pending, or authentication-required payments; pending money is not spendable credit.
- Return a durable pending-operation status while additional funding is collected. Recheck current allowance, consent, service coverage, and limits before admitting the waiting work. Do not hold a database lease across payment or authentication, and do not assume that the original estimate is still current.
- Stop initiating automatic purchases after consent is withdrawn or applicable service ends, while still reconciling already submitted payments.
- Preserve unused credit when the subscription is canceled, according to existing policy.
- Define whether limits bound purchased credit or total card debits including tax/fees, and show that meaning. A manual purchase must not silently bypass a separately enabled usage-spending cap.
- Gate purchases by the applicable consent: a manual top-up does not enable overage or automatic purchases. Do not keep refilling an idle wallet after overage is disabled; define any permitted renewal-storage funding explicitly.

A failed top-up alone must not revoke already funded included usage or trigger media deletion. Confirmed insufficient funding for retained storage remains a distinct recovery condition.

### 1.9 Update application boundaries

Tasks:

- Introduce provider-neutral `/api/billing/...` application routes and response types.
- Keep temporary compatibility wrappers for existing application callers of `/api/stripe/...`.
- Change plan selection to internal plan/offer identifiers rather than Stripe Price IDs.
- Update billing settings, pricing displays, admin catalog tools, admission checks, callbacks, cron, recovery, and account erasure.
- Generalize database types and indexes using additive, resumable migrations. Do not rewrite historical financial evidence to look like it originated elsewhere.
- Specify schema versions and an idempotent backfill for neutral account/contract references, statuses, coverage, offers, and financial tombstones. During coexistence, confine legacy field reads to a compatibility repository and define one authoritative writer per engine; avoid uncontrolled dual writes or automatic inference of a provider from the most recently received event.
- Preserve immutable tariff publication, notices for applicable price changes, and scheduled effective dates.
- Keep upgrades payment-dependent, downgrades effective at renewal, and consumed allowance intact across plan changes.
- Remove new-quote cost-based credit caps and retention adjustments while preserving paid-service lineage, discounts/taxes, ordinary commercial proration, and idempotent credit application. Confirm that legacy `actual-cost-v1` operations cannot become the default policy again.
- Preserve the pricing contract shared by in-app pricing, estimates, `shared/website-pricing.ts`, the website pricing snapshot, and `scripts/sync-website-pricing.ts`. Remove public Stripe-ID requirements without exporting private provider metadata.

The billing screen should explain subscription status, paid-through date, included resources, weighted usage, wallet balance, reservations, deductions, receipts, overage consent, and top-up limits.

Update public read models as well as mutation routes. `UserResponse`, `PublicPlan`, `PlanResponse`, `toUserResponse()`, billing history, and admin summaries currently expose Stripe identifiers or derive capabilities from `stripeCustomerId` / `stripeSubscriptionStatus`. Replace those assumptions with internal offer identity, normalized state, and explicit action availability. Put any displayable provider name in optional descriptive metadata; UI decisions must not depend on it. Billing history must aggregate relevant historical providers, with stable internal receipt IDs and provider-scoped pagination; keep usage statements distinct from provider payment documents.

### 1.10 Replace provider-owned usage scheduling

Stripe schedules and monthly meter items currently supply some timing and transition coordination. Removing meters must not remove those responsibilities.

- Own monthly usage anchors and half-open UTC windows in Callery; handle month-end dates, leap years, and annual paid coverage deterministically.
- Run resumable boundary processing from cron and check boundaries during admission so a delayed cron cannot allow stale quotas or rates.
- Preserve the existing successful-email and in-app notice requirement, with at least 30 days before applicable usage-price changes. Failed notification delivery postpones activation.
- Coordinate downgrade, tariff replacement, included allowance, and retained-storage funding in one ordered transition. Keep base-plan repricing separate from usage repricing.
- Close and archive old periods without moving their accepted jobs into the new allowance. Skipped boundaries must not duplicate allowance or blindly create retroactive storage charges; document recovery for each missed interval.
- Preserve the fixed one-time trial expiry; login, month boundaries, reassignment, and migration do not replenish it.

### 1.11 Preserve durable operations and account isolation

- Preserve standalone MongoDB support. Keep atomic, revision-checked account updates and fencing for entitlement, consent, tariff, and lifecycle changes; do not introduce a mandatory replica-set transaction dependency.
- Keep provider calls outside retried account-mutation callbacks. Persist an operation before external side effects, then reconcile the result through a durable outbox/inbox workflow.
- Define explicit states such as pending, action-required, succeeded, failed, canceled, and uncertain. A timeout is uncertain, not proof of failure.
- Deduplicate economic-payment receipts by provider, merchant account, environment, and external payment identity, regardless of event type or claimed purpose. Validate the payment's intended purpose separately; operation keys may also include purpose, but cannot bypass payment-level uniqueness.
- Bind checkout, portal, operation-status, invoice, and refund actions to the authenticated account. Derive amounts and offer terms on the server; validate return origins and never trust browser-supplied customer IDs or prices.
- Retain a reconstructable audit trail for funding, deductions, releases, refunds, and migration adjustments. Preserve existing ledger compaction so growing history does not exceed MongoDB document limits.
- Retain source and destination references in financial tombstones after erasure. Late payments must settle financially without recreating personal content, paid access, or automatic-purchase consent.
- Before applying a delayed payment-success event, reconcile current authoritative refunds, disputes, and cancellation state. A success event delivered after its reversal must not recreate revoked credit or access. Retain separate payment, reversal, and fulfillment identities so retries converge on net economic state.

### 1.12 Update launch gates, runtime configuration, and operations

- Replace the Stripe-specific acceptance schema and live-key detection in `launch-gate.ts`. Bind reviewed evidence to the billing engine, provider, merchant account, environment, catalog, and external offers.
- Require metering/grant evidence only for the legacy engine. Require local prepaid settlement and automatic-purchase evidence for the new engine; preserve existing upload, storage, processing, concurrency, and retention checks.
- Generalize secret validation, initialization/index reports, seed safety, migration scripts, CI billing smoke checks, `.env.example`, setup/billing/API documentation, and runtime/deployment secret bindings. Keep filled deployment files unchanged unless separately requested.
- Load only the adapter needed for a contract or operation. A Dodo-only deployment must not require Stripe credentials; self-hosted billing-disabled builds must not initialize either provider.
- Replace the shared `{ db, stripe }` runtime dependency and unconditional cron `getStripe()` calls. Select work by neutral operation/contract state and route each item through its saved provider, not queries requiring `stripeSubscriptionId` or `stripeCustomerId`. Keep local boundaries, paid trial/admin processing, wallet settlement, and receipt repair runnable without instantiating a payment client; a failed legacy adapter must not abort unrelated work for another provider.
- Verify SDK, raw-webhook-body handling, and crypto compatibility on the supported Node/Next.js runtime and the existing vinext build path. Preserve the separate Workers readiness boundary; this billing work does not certify or switch the production runtime.
- Add actionable alerts for stuck payments, unprocessed webhooks, delayed boundaries, aging reservations, migration discrepancies, and ledger imbalance. Provide audited reconciliation/replay tools; corrections use traceable entries rather than silent balance edits.
- Add customer notifications for low credit, successful/failed automatic purchases, authentication required, limits reached, renewal failure, and migration actions. Reuse existing recovery warnings on days 0, 23, and 29 within the 30-day recovery window.

### 1.13 Prove the extension boundary before implementing Dodo

Part 1 is complete only when adding another adapter no longer requires changing ledger, entitlement, usage, catalog, or public-response semantics.

- Run a shared adapter contract suite against Stripe and an independent test adapter. The test adapter must use opaque IDs that do not match Stripe prefixes, different lifecycle vocabulary, no meters/grants/schedules, and successful payments without a mandatory invoice or Charge object. Do not reuse a fake Stripe SDK as the second adapter.
- Through that adapter, prove publication and purchase of an internal offer, verified paid coverage, renewal, manual top-up, consented automatic funding or an explicitly unsupported/manual fallback, pending/action-required handling, plan-change capability handling, cancellation, reversals, and reconciliation. Run manual Lifetime funding without a base subscription.
- Prove the same commercial offer can have two bindings and historical receipts remain resolvable after changing the default purchase provider. Rebinding alone must not reprice users or issue resource grants.
- Exercise public billing/pricing read models, admission, callbacks, cron discovery, admin review, initialization, and erasure with Stripe credentials absent and the Stripe adapter unavailable. Local prepaid operation must not fail because unrelated legacy reconciliation cannot connect.
- Add an automated dependency-boundary check covering aliases, relative imports, re-exports, dynamic imports, and type-only dependencies. Forbid direct and transitive access from the core and product UI/shared DTOs to Stripe SDK/adapter internals. Permit concrete adapters only at approved transport/composition and legacy migration boundaries.
- Maintain an explicit list of remaining Stripe-specific fields, imports, routes, and fixtures, each with its adapter/legacy reason and retirement condition. Historical names and compatibility endpoints are allowed; shared business decisions based on them are not.
- Retain the Stripe package and operational adapter until legacy obligations allow retirement in Part 2. Part 1 adds no Dodo SDK, live credentials, provider provisioning, or automatic customer migration.

### 1.14 Remove the unnecessary money-protection machinery

Deliver this cleanup in the same implementation sequence as the new core, rather than preserving it as a permanent dependency behind the Stripe adapter.

| Area | Required treatment for new work |
| --- | --- |
| Subscription and Lifetime funding | Keep payment/ownership evidence; remove retained operating-cash and lifetime-hosting-reserve admission requirements |
| Included resource usage | Reserve allowance only; do not require wallet funds or estimated expense funding |
| Extra retail usage | Keep wallet reservations, deductions, refunds, rounding protection, and payment provenance; remove AI/storage/provider-fee expense reservations |
| Bundled AI, search, and exports | Keep existing entitlement, workload, retry, and export-frequency limits; remove cost-attestation or per-customer expense-wallet requirements |
| Plan proration/refunds | Use the commercial policy and verified original payment/service value; remove new cost-based refundable-base calculations and retention deductions |
| Catalog publication and launch | Keep payment/offer acceptance, physical units, safe execution limits, and storage checks; remove profitability targets, cost-contract attestations, and expense-review expiry requirements |
| Financial reviews | Keep real funding mismatch, debt, duplicate-payment, refund/dispute, and ownership reviews; cost-only historical findings are nonblocking for new retail work |
| Monitoring | Retain useful operational measurements and provider-dashboard alerts; no replacement customer expense-budget or profitability subsystem |

Implementation tasks:

- Trace helpers such as `reserveCost`, `reserveEntitlementOperatingCosts`, `retainedFundingCapacity`, `refundableBaseMicros`, fee amortization, and `MANAGED_COST_POLICY_JSON` requirements. Remove them from new admission, purchase fulfillment, quote, and publication paths wherever still reachable.
- Split retail ledger fields and source-payment provenance from historical `costMicros`, `reservedCostMicros`, operating-capacity, cost-policy fingerprint, and fee-budget fields. Do not erase old records or turn estimated expenses into actual customer debt. New retail records must not populate unused compatibility fields merely to satisfy old validators.
- Route accepted legacy operations through a versioned recovery adapter only when their recorded terms require it. Remove compatibility code with no retained obligations. Preserve genuinely unresolved payment or provider execution outcomes without requiring missing expense estimates before new independent work can proceed.
- Classify old review reasons explicitly before migrating them. Never blanket-clear unknown reviews or real debt/disputes. Proven expense-only reviews become historical observations and cannot trigger a new funding hold or retention deadline.
- Remove obsolete settings, UI requirements, environment examples, setup steps, catalog validators, launch evidence, scripts, and tests that otherwise reinstate the retired expense model. Preserve optional observation data without maintaining an unnecessary expense-control engine to interpret every new operation.
- Replace tests that enforce obsolete cost budgets with tests for the agreed retail money flow; retain tests covering immutable accepted legacy terms and actual financial uncertainty.

### Part 1 completion criteria

- The billing core imports no Stripe SDK types and makes no direct Stripe API calls.
- Core billing scenarios pass using a fake payment adapter.
- Stripe remains operational through its adapter.
- New-model prepaid accounting works without provider meters or Credit Grants.
- Existing financial history, accepted work, allowances, balances, and legacy settlement remain recoverable.
- A documented migration boundary prevents legacy and new engines from charging the same usage.
- Billing-disabled self-hosted deployments require no payment-provider credentials.
- Standalone MongoDB, safe initialization, provider-specific launch evidence, and shared website pricing remain supported.
- Monthly boundary processing and scheduled notices no longer require provider meter items for new-model accounts.
- Internal commercial offers and provider bindings are separate; adding a new binding does not change prices, allowances, or historical lookup.
- Neutral schemas, public responses, saved operations, and cron queries pass the independent-adapter scenarios in section 1.13, and the dependency-boundary check passes.
- The money-flow rules and section 1.14 cleanup pass with no cost-policy configuration or provider-expense evidence: paid included work, funded extra usage, bundled enrichment, plan quotes, publication, search, and exports follow their commercial and execution policies.
- No new operation creates a provider-expense reservation, a per-customer operating-cash budget, or a profit-based credit deduction. Missing fee attribution and expense-only reviews do not change customer wallet value or authorize media deletion.

## Part 2 — Integrate Dodo Payments and migrate

### 2.1 Validate the provider contract and payment flows

Use Dodo for collection while Callery remains the accounting authority.

| Customer action | Proposed Dodo flow |
| --- | --- |
| Subscribe or renew | Normal recurring subscription |
| Buy usage credit manually | One-time hosted checkout |
| Buy Lifetime | One-time hosted checkout |
| Authorize automatic usage purchases | Separate on-demand mandate |
| Trigger an authorized automatic top-up | Charge the on-demand subscription |

Dodo's on-demand charge endpoint cannot charge an ordinary recurring subscription, so store separate references and lifecycle state for the base subscription and automatic top-up mandate. An on-demand mandate does not itself grant a paid plan.

Validate in test mode:

- Supported payment methods, currencies, mandate requirements, and customer authentication.
- Charge amounts, pacing limits, safe retry rules, and duplicate-request behavior.
- Tax treatment and receipts for usage-credit purchases, including any account-specific requirements.
- Clear separation between purchased wallet value and the customer's total payment, taxes, or currency-related fees.
- Product configuration for recurring billing, including payment frequency versus total subscription duration.

Default to the existing USD wallet model. Adding multi-currency wallet conversion is a separate scope decision.

Complete this capability check before enabling automatic collection. Record the actual minimum-charge and fee behavior for USD 5 purchases; if a target payment method cannot support automatic charges, offer manual funding and pause unfunded work. Any unsupported feature must have a visible supported fallback, rather than an assumed SDK capability.

### 2.2 Build the Dodo adapter

Tasks:

- Add the server-side Dodo SDK/client and hosted Checkout Sessions integration.
- Configure explicit test/live separation and server-only secrets.
- Map published internal offers to Dodo products without making those products the source of allowance or usage policy.
- Implement subscription checkout, renewal reconciliation, cancellation, receipts, manual top-ups, Lifetime purchases, and customer billing management.
- Implement separately consented automatic top-up mandate setup and charging.
- Verify webhooks and normalize payment, subscription, refund, and dispute events into internal events.
- Persist incoming events durably and deduplicate both event delivery and economic payment fulfillment.
- Reconcile missed webhooks and lost responses before creating replacement payments.
- Apply bounded retries only for eligible failures, respecting Dodo's retry guidance. An uncertain result must not trigger an immediate new charge.
- Verify signed raw webhook bytes and timestamp freshness before processing; validate merchant/business identity and applicable brand/environment. Acknowledge only after durable receipt, then process resumably. Use the installed SDK verification contract and Dodo's [webhook documentation](https://docs.dodopayments.com/developer-resources/webhooks).
- Establish the documented idempotency/recovery contract for each create/charge endpoint. Do not assume that SDK retries, arbitrary idempotency headers, or operation metadata guarantee duplicate-charge prevention; retain an uncertain operation if safe recovery is unavailable.
- Treat payment-method recovery as a possible collection operation: Dodo documents that updating an `on_hold` subscription can automatically charge remaining dues. Reconcile any returned payment and the original obligation before sending another renewal or top-up charge; verify this behavior separately for the on-demand mandate. See [Update Payment Method](https://docs.dodopayments.com/api-reference/subscriptions/update-payment-method).

Separate mandate state from subscription state:

- Tag and verify the purpose of each external subscription and payment. Mandate-only authorization, including a zero-value setup, grants neither wallet credit nor base-plan allowance.
- An on-demand mandate's `subscription.active`, `on_hold`, or cancellation events must not mutate the base-plan entitlement. Dodo can still accept another on-demand charge after `on_hold`; Callery must enforce consent and retry limits itself. See [on-demand failure behavior](https://docs.dodopayments.com/developer-resources/ondemand-subscriptions).
- Disabling automatic purchases or deleting the account must stop local initiation and close applicable remote authorization/checkout paths. Reconcile any charge already in flight.

Plan changes:

- Select and verify the proration mode that matches the intended customer terms.
- Explicitly request payment-failure behavior that preserves the source plan.
- Confirm settlement before granting paid upgraded access; a successful change-plan API response is insufficient.
- Preserve consumed allowance and avoid duplicate unused-service credits.
- Verify renewal downgrades, cancellation of scheduled changes, annual windows, and Lifetime conversion separately.
- Explicitly compare proration modes: Dodo's `prorated_immediately` resets the billing cycle, while `prorated_immediately_keep_cycle` preserves it for supported changes and has interval restrictions. Do not assume equivalence with Stripe's existing behavior. Bind preview amount, effective dates, source revision, and expiry to confirmation; refresh stale previews. See [Dodo proration modes](https://docs.dodopayments.com/developer-resources/subscription-upgrade-downgrade).
- For immediate paid changes, establish in Test Mode whether hosted checkout fixes the accepted gross amount and currency through payment. If the plan-change API cannot enforce those terms, verify a manual invoice flow that freezes the total before its hosted link is issued. After exact payment, verify the owned source and apply a single no-charge plan change. Retain uncertain payments or provider changes for reconciliation. Any paid adjustment that cannot be applied needs an owned return path. [Dodo finalize invoice](https://docs.dodopayments.com/api-reference/invoices/finalize-invoice) [Dodo change plan](https://docs.dodopayments.com/api-reference/subscriptions/change-plan)
- Reconcile discounts, provider/customer credits, tax, partial refunds, voids, and zero-due renewals against verified commercial coverage. Zero cash due is neither automatic failure nor permission to grant arbitrary allowances or purchased wallet funds.
- Implement recurring-to-Lifetime as a coordinated one-time purchase and source-contract transition; Dodo's recurring change-plan flow does not represent a one-time Lifetime product. Preserve paid-source access on failed conversion and stop future base renewals only after successful conversion.

Customer portal controls:

- Restrict provider-portal actions to those compatible with Callery's coordination. Keep plan changes and pauses disabled until separately supported; allow payment-method management, receipts, and period-end cancellation.
- Verify Dodo's cancellation settings explicitly: immediate and next-billing-date cancellation are enabled by default. Disable immediate cancellation for the intended paid-through-period policy and reconcile changes from the dashboard or portal as well as the app.
- Distinguish the base subscription from the top-up mandate in customer management. Canceling a mandate does not cancel paid access; ending base service must stop unauthorized future refills.
- Verify effective settings in test and live accounts; do not inherit defaults. See [Dodo customer portal controls](https://docs.dodopayments.com/features/customer-portal).

### 2.3 Keep provider credits and meters outside core accounting

Dodo offers native credit entitlements and usage meters. Do not make them a required dependency for this design.

- Callery calculates weighted usage, performs admission checks, reserves funds, and settles deductions.
- Dodo collects the subscription price or authorized prepaid purchase.
- If provider-side credit displays or reporting are added later, define them as derived views with reconciliation rules, never a second independently spendable wallet.
- Disable any collection path that could also bill locally settled prepaid usage at month end.
- Explicitly configure and test provider customer-balance behavior on top-up checkout and charge requests. Dodo customer balances and subscription credits are distinct from Callery's wallet; prevent purchases of provider wallet credit or circular funding unless a separately designed, traceable conversion is supported. See [on-demand charge parameters](https://docs.dodopayments.com/api-reference/subscriptions/create-charge).

### 2.4 Migrate existing financial state and contracts

First determine whether active paid customers or unresolved Stripe financial operations exist. If none exist, omit unnecessary customer migration while preserving any retained historical evidence.

For affected accounts, implement a resumable migration with dry-run reporting and these checkpoints:

1. Inventory the source contract, paid-through date, usage window, allowances consumed, storage peaks, accepted work, wallet lots, grants, schedules, and pending payments.
2. Select a cutover boundary, preferably the end of the already paid period.
3. Prevent new source automatic purchases and coordinate new admissions at cutover without interrupting already accepted work.
4. Reconcile source funding, meter delivery, invoices, refunds, and unresolved operations. Keep ambiguous settlement under its original engine until resolved.
5. Establish one opening wallet balance from reconciled economic value. Do not add local wallet value and Stripe grant value together; they may represent the same deposit.
6. Mark transferred value and source grants so it cannot be spent or credited again through the old path. Resolve unused remote-grant eligibility before the new balance becomes spendable.
7. Preserve tariffs and receipts for accepted work. Set an explicit ownership boundary so each usage item settles through exactly one engine.
8. Create or migrate the Dodo contract with the correct next billing date and preserve existing paid access until then.
9. Coordinate source cancellation and destination activation so there is one renewal collector for each service interval.
10. Enable Dodo automatic purchases only with valid destination authorization; do not assume consent or mandate portability.
11. Verify balances, entitlements, periods, and external mappings before completing the account migration.

Additional cutover requirements:

- Migrate or explicitly resolve scheduled downgrades, scheduled cancellation, discount terms, provider-held credits, pending plan-change checkouts, refunds, and disputes. Reject conflicting new operations while the affected transition is fenced.
- Keep source cancellations scoped to their source contract. A late Stripe cancellation or failed invoice after migration must not cancel the Dodo entitlement or restart its retention clock.
- Preserve and reconcile genuine historical source debt or disputes as separate obligations. Contract scoping prevents stale events from replacing the destination state; it does not erase valid financial restrictions or outstanding liabilities.
- Resolve source meter outboxes and already credited-but-not-invoiced usage before retiring source grants. Reconcile remaining source obligations against deductions already reflected locally: subtract only amounts not already represented in the opening balance, and carry reservation ownership without double holds. Never subtract the same earned usage again merely because its source invoice is still pending.
- For a proven positive wallet on an ended Stripe subscription, record a scoped retirement approval before retiring the eligible grants. Verify each grant's captured cash, finalized usage debits, and remaining credit against the existing local balance. Pause new Stripe billing, usage, and destructive recovery during retirement. Require an independent post-retirement read for the same grants and amount before the paid Dodo checkout can activate the existing balance.
- Store source/destination mappings by stable account and provider identity, not email. Assisted migration may create an additional provider customer record; verify the returned mapping before linking it.
- Prove the migration checkpoints and balance reconstruction with disposable backup/restore and interrupted-resume exercises before moving a paid cohort.

Preserve Lifetime ownership, trial history, administrative grants, and historical payment evidence without creating new purchases or allowances.

For verified directly purchased Stripe Lifetime ownership, link the exact pre-provisioned Dodo customer using scoped account metadata and move only after the old usage-only contract and final tracked usage window have ended. Preserve the original captured Stripe payment and any proven wallet balance. The handoff creates no Dodo checkout, deposit, subscription, or recurring allowance.

For saved cards, assess Dodo's assisted processor-to-processor subscription migration. Wallet payment methods may require fresh authorization. Dodo's import does not cancel Stripe subscriptions; cancellation timing must be explicitly coordinated to prevent duplicate renewal charges.

Do not handle raw card data in the application or repository.

### 2.5 Roll out in stages and retire Stripe

Suggested order:

1. Complete isolated Dodo test-mode payment and failure scenarios.
2. Enable a controlled cohort of new Dodo customers.
3. Confirm automatic webhook delivery, reconciliation, wallet correctness, and customer billing flows.
4. Route new purchases to Dodo while existing contracts stay with their recorded provider.
5. Migrate existing accounts in reviewed cohorts at explicit boundaries.
6. Disable new Stripe checkout and automatic top-up creation after all applicable accounts move.
7. Continue handling late Stripe payments, refunds, disputes, and unresolved invoices.
8. Retire operational Stripe code/configuration only after reconciliation and the applicable historical obligations are complete.

Rollback must respect completed money movements. Stop new destination enrollment or migration and resume from durable account checkpoints; do not blindly reactivate old renewals or restore a stale wallet snapshot.

### Part 2 completion criteria

- Subscription purchases and renewals grant paid resources exactly once.
- Manual and automatic Dodo top-ups fund the local wallet exactly once.
- Automatic purchases respect consent, purchase limits, and payment-method requirements.
- Failed or pending payments do not create spendable credit or upgraded access.
- Usage accounting requires neither Stripe nor Dodo meters.
- Migrated accounts retain paid access, historical usage, wallet value, and Lifetime ownership.
- No account has duplicate renewal collection or duplicate prepaid usage settlement.
- Late events, refunds, disputes, and account erasure remain reconcilable.
- Customer-facing billing history explains payments and usage deductions accurately.
- Portal defaults and top-up mandate events cannot bypass paid-access or consent rules.
- Dodo-only initialization/build/runtime checks succeed without Stripe credentials, and launch evidence is scoped to the actual provider and engine.

## Verification strategy

Use existing meaningful tests where available, then add coverage for changed financial boundaries.

| Area | Required cases |
| --- | --- |
| Subscription funding | Initial payment, duplicate payment events, renewal success/failure, annual monthly allowance windows |
| Weighted usage | 1×/3×/5× weights, 15-second rounding, partial included allowance, recording minimums, frozen tariffs |
| Calendar and scheduling | Month-end/leap-year anchors, half-open periods, delayed cron, late renewal, failed price notice, simultaneous downgrade/repricing |
| Concurrency | Simultaneous recordings/uploads, allowance reservation order, insufficient funds, release after failure |
| Long-running work | Completion across boundaries/cutover, reservation timeout during execution, uncertain provider result, crash recovery |
| Wallet | Manual funding, repeated USD 5 purchases, fractional deductions, pending purchases, caps, refunds/disputes |
| Financial coverage | Discounts, provider credits, zero-due renewal, partial refund, residual fractions, rounding reserves, immutable funding provenance |
| Payment reliability | Duplicate/out-of-order webhooks, missed webhooks, restart, response loss, authentication required, uncertain settlement |
| Mandate and portal isolation | Mandate-only setup, mandate `on_hold`/cancellation, portal/dashboard edits, consent withdrawal during charge, base access preserved |
| Account isolation | Another user's checkout/receipt/portal references, stale offer/quote, wrong merchant or test/live event, invalid/stale signature |
| Storage | Peak increments, deletion, retained excess at renewal, allowance/rate changes, exactly one baseline |
| Plan changes | Successful/failed upgrade, renewal downgrade, scheduled change cancellation, Lifetime conversion |
| Migration | Opening-balance reconciliation, late source events, in-flight jobs, grant retirement, no duplicate renewal or usage collection |
| Recovery and erasure | Funding restoration, storage nonpayment, existing retention rules, financial tombstones, no deletion from configuration errors |
| Deployment modes | Managed billing, billing-disabled self-hosted, trial, Internal, Custom, administrative grants |
| Runtime and initialization | Standalone MongoDB and replica set, Dodo-only/legacy provider settings, empty fresh seed, Node managed/self-hosted builds, vinext build compatibility |
| Operations | Durable acknowledgement, replay without duplicate fulfillment, ledger reconstruction/compaction, interrupted migration restore, late source cancellation |
| Pricing distribution | Published offer consistency across app estimates, public pricing, website export, and stored website snapshot |
| Adapter independence | Non-Stripe-shaped IDs/statuses, payment without invoice/meter objects, no Stripe credentials, transitive dependency checks, capability fallback |
| Catalog and schema separation | One offer with two bindings, binding-only change without repricing, resumable legacy checkpoint/backfill, neutral public response and multi-provider history |
| Recovery collection | Card update that creates a payment, scheduled-provider retry versus app retry, on-demand recovery, no duplicate dues/top-up collection |
| Cross-engine funds | Old reservation settles while new work is admitted, refund versus usage race, ownership transfer crash, one shared available balance |
| Partial delivery | Transcript saved but enrichment fails, batch partial success/retry, separately requested retranscription, deleted-recording callback |
| Reversal ordering | Refund/dispute before delayed success, pending refund during admission, failed refund release, no restoration of revoked funds |
| Outages | Paid proof remains usable until expiry, unproved renewal pauses safely, provider outage does not start media deletion |
| Expense independence | No cost-policy config, unknown/changed/expired cost estimates, missing fee attribution, and expense-only legacy review do not block valid customer work or publication |
| Commercial credits | New unused-service credit ignores incurred/estimated provider costs and reserves, accepted legacy terms remain isolated, credit cannot be issued twice |

### Worked financial acceptance examples

These are independent synthetic fixtures, not published offers. Assume USD 0.01 per weighted minute, a USD 0.01 positive-audio-overage minimum, USD 0.20 per excess GiB of monthly peak, explicit overage consent, no unrelated holds, and no taxes or fees in the fixture.

| Starting state and action | Expected result |
| --- | --- |
| USD 5 available, one weighted minute included; transcribe one actual Gemini minute at 3× | Consume one included minute and two chargeable weighted minutes; settle USD 0.02; USD 4.98 remains |
| USD 5 available, no included minutes; transcribe 15 Soniox seconds at 1× | One weighted block, with the positive-overage minimum applied; USD 0.01 settles and USD 4.99 remains |
| USD 0.02 available; two concurrent jobs each need USD 0.02 | At most one is admitted without additional confirmed funding; the other waits or is rejected before provider submission |
| USD 0 available; USD 5 purchase submitted but pending | USD 0 is spendable; confirmation grants USD 5 once, and a duplicate event grants USD 0 more |
| USD 5 funded with no prior spending; reserve USD 0.02, then deliver the transcript while summary fails | Reservation settles once as USD 0.02 spent; USD 4.98 is available; summary retry creates no audio debit |
| USD 5 available; 2 GiB included and 3 GiB retained, with no existing peak charge | Debit USD 0.20 once; deleting to 2 GiB does not refund it; raising the same-period peak to 3.5 GiB adds USD 0.10 |
| USD 5 funded, USD 1 already spent, USD 0.50 still reserved under the old engine | Cutover exposes USD 3.50 available; settling the old USD 0.50 hold leaves USD 3.50 available and USD 1.50 spent |
| USD 5 purchase fully refunded before its delayed success webhook is processed | No spendable credit or new entitlement is created from that stale success |
| Paid plan has sufficient included minutes and storage; usage wallet is empty and no cost schedule exists | Included work is admitted with resource reservations only; no customer cash or expense hold is created |
| Verified purchase promises USD 5 wallet value; processor reports a USD 0.50 fee | Wallet receives USD 5 once; the USD 0.50 is an optional business-expense observation, not a wallet deduction |
| Same retail job and allowance state; provider expense estimate changes or expires | Customer quote, debit, and eligibility are unchanged; normal execution/configuration limits still apply |
| Current-policy unused-service credit is USD 4; historical AI expenses were USD 3 | Apply USD 4 of service credit under the verified commercial policy; do not invent a USD 3 retention deduction or create usage-wallet credit |

Extend these fixtures with real provider rounding, taxes, and credit allocation during sandbox acceptance; local conservation and no-double-collection assertions must still hold.

Run appropriate unit, type, lint, database integration, provider sandbox, and browser checks. Distinguish mocked adapter tests from real provider collection and automatic webhook-delivery evidence.

Use disposable databases/storage and process-only test overrides. Preserve user-owned `.env` files, the shared test origin, and all existing processes. Verify host tool versions against the repository requirements before running project checks. Read the installed Next.js guides relevant to any application code being changed.

## Recommended implementation sequence

| Order | Work package | Depends on |
| --- | --- | --- |
| 1 | Accounting baseline, agreed money flow, and current-versus-legacy expense-path inventory | Existing implementation review |
| 2 | Core domain extraction, expense-control removal/isolation, neutral schemas/read models, and separate offer/binding identities | Baseline and money-flow rules |
| 3 | Adapter contract, Stripe adapter, and independent adapter contract tests | Core boundaries |
| 4 | Retail-only local prepaid settlement, resource admission, top-ups, and commercial plan-credit handling | Core and adapter contract |
| 5 | Neutral routes/UI, local scheduling, simplified launch/configuration requirements, migrations, dependency checks, and sections 1.13–1.14 acceptance | Local prepaid engine and expense cleanup |
| 6 | Dodo adapter and real test-mode acceptance | Part 1 and Dodo capability validation |
| 7 | Controlled rollout and account migration | Dodo acceptance and reconciled migration tooling |
| 8 | Stripe retirement | Completed migration and legacy financial reconciliation |

## Decisions to finalize during implementation

Resolve these together during the implementation policy pass before enabling the affected collection behavior. They do not block initial domain extraction; retain current published terms where no change is explicitly chosen. The separation of customer retail accounting from business expenses is already part of the target design, not an optional later decision:

- Confirm which published prices and allowances must be preserved for existing customers.
- Confirm the default top-up amount, threshold, automatic purchase limits, and whether to expose a separate usage-spending cap initially. USD 5 is the proposed incremental purchase example.
- Confirm whether active Stripe subscribers require assisted card migration or a fresh Dodo checkout.
- Validate Dodo's tax/product treatment for prepaid usage purchases and communicate whether advertised amounts include tax.
- Confirm customer-visible policies for unused included allowance, unused purchased credit, and refunds; preserve current terms unless explicitly changed.
- Verify the exact upgrade proration and interval-transition behavior before selecting Dodo modes; document any unavoidable change to existing commercial terms.
- Confirm automatic-purchase limit semantics for tax/fees, and how retained-storage funding behaves when overage or automatic funding is disabled.
- Verify the receipt, checkout, billing email, support, terms, and refund wording needed for Dodo's merchant-of-record flow before customer rollout; do not describe its receipts as Callery-issued invoices.

## Provider references

Reviewed for this plan on 2026-11-18. Recheck the applicable API contract during implementation.

- [Dodo subscription integration](https://docs.dodopayments.com/developer-resources/subscription-integration-guide)
- [Dodo on-demand subscriptions and charge restrictions](https://docs.dodopayments.com/developer-resources/ondemand-subscriptions)
- [Dodo plan changes, proration, and payment-failure behavior](https://docs.dodopayments.com/developer-resources/subscription-upgrade-downgrade)
- [Dodo credit-based billing and application admission responsibility](https://docs.dodopayments.com/features/credit-based-billing)
- [Dodo assisted subscription and saved-card migration](https://docs.dodopayments.com/miscellaneous/subscription-migration)
- [Dodo webhook signatures and durable event handling](https://docs.dodopayments.com/developer-resources/webhooks)
- [Dodo customer portal settings and cancellation controls](https://docs.dodopayments.com/features/customer-portal)
- [Dodo payment-method updates and recovery collection](https://docs.dodopayments.com/api-reference/subscriptions/update-payment-method)
- [Dodo on-demand charge and customer-balance parameters](https://docs.dodopayments.com/api-reference/subscriptions/create-charge)
