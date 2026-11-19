# Managed billing

Managed billing serves individual accounts. Organizations remain self-hosted. Billing-disabled self-hosted deployments require no Stripe credentials. Preserve saved deployment configuration and running services; use disposable databases/storage and process-only overrides for acceptance tests.

## Dodo test-mode integration

Stripe remains the default for customer checkout. An isolated managed test deployment can select `BILLING_NEW_CHECKOUT_PROVIDER=dodo` for eligible new accounts. Existing accounts with Stripe payment history stay on Stripe. The test integration rejects live Dodo keys and the production app and website origins.

For a pilot, keep `BILLING_NEW_CHECKOUT_PROVIDER=stripe` and set `DODO_PAYMENTS_PILOT_SUBJECTS_JSON` to a JSON array of authenticated account IDs. Eligible accounts in that list see Dodo offers after signing in. A pending or completed payment stays with its recorded provider when an account leaves the pilot. New Dodo collection still requires that environment’s published offers and launch settings.

Provide `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`, `DODO_PAYMENTS_BUSINESS_ID`, and `DODO_PAYMENTS_BRAND_ID` through the test process. Create fixed USD test products in the configured brand. Use tax-exclusive amounts, with one recurring charge per month or year and a term extending past the first renewal. Lifetime uses a one-time product. In **Admin → Plans → Dodo test catalog**, enter Callery's retail amounts, allowances, and usage rates, then bind each plan key to its Dodo product ID. Review and publish. The app verifies products before publication and keeps the offer terms and bindings, with a stable version for checkout. These steps require no Stripe credentials or published Stripe catalog.

Existing isolated testers may still bind a legacy published test catalog through `DODO_PAYMENTS_TEST_OFFER_BINDINGS_JSON`. Callery checks those mappings only when the setting contains valid entries and there is no standalone publication. A mapping must match a current, purchasable offer and its archived version. If there is no eligible offer, the usage job reports `publication_required` for new subscription checkout. Existing customers can still use the payment capabilities configured for their account. The production website pricing export continues to use its established publishing workflow.

To change usage rates for existing prepaid accounts, publish the reviewed catalog, then choose **Schedule rollout of published usage rates**. The rollout applies only to accounts on the same base price, interval, allowances and payment product. Callery records an in-app notice and an accepted send from its configured email service. A failed or disabled email delays the rollout. The earliest change is a monthly usage boundary at least 30 days after both notices. Accepted recordings and staged uploads keep their original rate. A pending plan change or staged upload may defer the rate to a later window, and a verified change to a different plan uses the terms the customer accepted.

For customer receipts and payment-method updates, allow the test portal after reviewing **Settings → Subscriptions** in Dodo. Keep immediate cancellation, subscription updates, subscription pauses, retention offers, and customer-initiated retry disabled. Confirm that cancellation at the next billing date works, then set `DODO_PAYMENTS_TEST_PORTAL_REVIEWED=true` in the test process. Updating the payment method on an overdue subscription can collect the remaining renewal charge. [Dodo customer portal controls](https://docs.dodopayments.com/features/customer-portal) [Dodo payment-method updates](https://docs.dodopayments.com/api-reference/subscriptions/update-payment-method)

With an active recurring fixture that has passed checkout verification, run `node scripts/dodo-app-sandbox.mjs portal <state-file>`. The diagnostic checks the existing fixture session, paid subscription, and matching Dodo customer before opening a Test Mode portal session. It stores the temporary link in the private state file. In the browser, verify the fixture's subscription, receipt and payment methods, the return to Callery, and the cancellation controls and paid access through the renewal date. Record the browser review separately. [Sandbox diagnostic](../scripts/dodo-app-sandbox.mjs)

Register `/api/billing/webhooks/dodo` against the same test account. A successful webhook response acknowledges verified delivery into the inbox. The authenticated `/api/cron/process-usage` job then reads provider payment evidence and applies paid coverage or a wallet deposit exactly once. Stripe and local usage settle through their original billing engine. Account closure retains references needed to finish provider cancellation after erasure.

Use `pnpm exec tsx scripts/billing-event-replay.ts report` with `--provider`, `--merchant`, `--environment`, and the intended `MONGODB_URI` in the command process to inspect stuck inbox deliveries. Review the reported row ID and token for a `needs_review` event. To approve another retry cycle, run the same command in `requeue` mode and pass `--row`, `--expected-review`, `--operator`, `--case` and `--confirm`. Use the same `--partition` for a discovered reversal. The inbox retains prior attempts and the operator decision, and the next normal worker run verifies payment evidence. [Inbox replay command](../scripts/billing-event-replay.ts)

Enable the test manual wallet product through `DODO_PAYMENTS_TEST_WALLET_PRODUCT_ID` and `DODO_PAYMENTS_TEST_MANUAL_TOPUPS_ENABLED=true` after verifying in Dodo test mode that checkout cannot spend Dodo wallet credit or discounts to buy Callery wallet value. For local accounts, included resources need no wallet and extra usage consumes the balance in Callery without a provider meter event. A verified refund reverses the original unused wallet principal. A dispute or an unverifiable refund can place the applicable account under review while preserving money committed to accepted work.

An operator can use [the wallet refund command](../scripts/dodo-wallet-refund.ts) to return a whole unspent Dodo deposit to its original payment, including for an erased account. `preview` reports wallet principal and gross payment separately. `start` requires the gross amount reviewed by the operator, a new UUID, and `--confirm`. Callery holds the deposit before submitting. Use `check` with the same UUID and payment. An uncertain response keeps the hold while Callery looks up the refund by operation metadata. Verified failure releases the hold and confirmed success removes the original principal once. `release-unsubmitted` applies only before submission. [Dodo refund API](https://docs.dodopayments.com/api-reference/refunds/post-refunds)

In Test Mode use `--partial-minor N` for a return in USD cents from a partly spent deposit. Use that flag consistently for `preview`, `start`, `check`, and `release-unsubmitted`. The provider must verify one tax-free wallet line, support for partial refunds on the original payment method, and enough unused principal after settled refunds and reserved usage. The operator holds the exact principal while Callery confirms the same amount and line on the original payment. Taxed deposits, multiple lines, uncertain prior refunds, and amounts below one cent require separate review. Verify a successful partial return, a lost response followed by lookup, and repeated returns up to the unused balance in the isolated sandbox. [Dodo payment line items](https://docs.dodopayments.com/api-reference/payments/retrieve-line-items) [Dodo refund API](https://docs.dodopayments.com/api-reference/refunds/post-refunds)

After a successful operator partial refund, run `verify-operator-refund <state-file> <operation-uuid>` with the original verified wallet top-up state. The read-only diagnostic checks the original payment and its line remainder, cumulative principal returned and debited, and a processed signed delivery for each refund. Run the check again with the next operation UUID after another partial return. Test recovery from an interrupted submission separately. [Sandbox diagnostic](../scripts/dodo-app-sandbox.mjs)

The command defaults to Test Mode. Live submission requires `--environment live` and `features.operatorWalletRefunds: true` in the reviewed launch record for the configured business, brand, and app origin. Verify the refund flow in Dodo Test Mode before adding that approval. Refunds use the original deposit and can be returned while checkout is paused or after the commercial catalog has changed. Preview and reconciliation are available through the scoped read connection, including after submission approval expires.

The usage cron records local account closeout after erasure, verified contract cancellation and payment-history reconciliation, settlement of accepted usage and payment operations, and resolution of unused credit and payment reviews. Erasure retains an accounting receipt for delivered transcription awaiting settlement, without retaining the transcript or audio. A verified refund updates the retained ledger, and later adverse payment evidence can reopen the archived status. Closeout keeps scoped financial references available for replay and never restores access or initiates collection or a refund.

For automatic top-ups, configure a separate test recurring product for Dodo's on-demand card authorization as `DODO_PAYMENTS_TEST_MANDATE_PRODUCT_ID`. Set `DODO_PAYMENTS_TEST_AUTOMATIC_TOPUPS_ENABLED=true` in the isolated app. The customer opts in to prepaid overage, sets their threshold and limits, then confirms their payment method in Dodo. The default block is USD 5. Daily and monthly limits use UTC and apply to credit principal before applicable tax. A pending or uncertain charge counts toward both limits. Turning automatic top-ups off stops new submissions and schedules revocation of the authorization. An accepted payment can still reconcile after the setting is turned off. A decline adds no credit and stops automatic funding until the customer reviews their settings. [Dodo checkout sessions](https://docs.dodopayments.com/developer-resources/checkout-session)

When the provider verifies a complete return of an automatic purchase before Callery credits it, Callery records the refund against the original payment and releases the pending charge. That purchase still counts toward the original spending caps. Automatic funding pauses for review if it was enabled, and eligible customers can buy credit manually. If credit already posted, the refund follows the wallet reversal rules for unspent, spent and reserved value.

The in-app inbox reports low credit, confirmed and failed automatic purchases, payment verification or method requests, reached automatic purchase limits, overdue renewals, and migration milestones. Notices link to Billing & Plans. Retrying delivery or clearing the inbox does not repeat a notice for the same event. Immediate funding failures shown to the customer before queuing continue to use the manual-funding prompt.

If a renewal payment arrives before the existing paid-through date, Callery keeps the current allowance and coverage in effect. It saves the verified next-period payment and checks its current status again at the boundary before extending service. A refund for a future period leaves the current paid period usable.

Customers can separately authorize top-ups for queued transcription and for supported uploads above their usual balance threshold. A job or upload session can then wait for successive payments within its caps. Every payment settles before the next is sent, and funds reserved for accepted work stay in place. The original browser, API, or simple upload session becomes ready after it reserves the required storage credit. While it waits, the app issues no upload URL and accepts no media for that session. Older single-PUT mobile upload clients and direct transcription retry after funding. Canceling a queued upload stops additional purchases for it while any submitted payment still settles.

The worker checks the paid-through date and the queued request deadline when it authorizes a new automatic purchase. An unsubmitted reservation that crosses either deadline is released, including its reserved spending cap. A purchase already submitted still reconciles against its original payment evidence.

The Dodo application sandbox diagnostic uses process-only settings, an isolated HTTPS app and a dedicated database named `callery_dodo_*`. Set `CALLERY_DODO_TEST_APP_URL`, `CALLERY_DODO_TEST_MONGODB_URI`, the test API key, business and brand IDs, and the isolated app's `CRON_SECRET`. Run it with host Node and a private state file directly under the system temporary directory. [Sandbox diagnostic](../scripts/dodo-app-sandbox.mjs)

Before starting a hosted checkout, run the read-only `preflight` command with a private JSON manifest. Set `environment` to `test` and supply the three exact IDs as `standard`, `manualCredit`, and `automaticMandate`. The diagnostic accepts either `DODO_PAYMENTS_API_KEY` in its process or a private key file referenced by `CALLERY_DODO_TEST_KEY_FILE`. The command checks the products and the enabled Test Mode webhook for the isolated app. A filtered endpoint needs payment success and failure, subscription activation, cancellation and expiry, and refund success. The paid checkout still has to produce a signed delivery that the worker accepts. [Dodo webhook configuration](https://docs.dodopayments.com/api-reference/webhooks/list-webhooks)

```bash
node scripts/dodo-app-sandbox.mjs preflight /tmp/callery-dodo-products.json
node scripts/dodo-app-sandbox.mjs checkout /tmp/callery-dodo-manual.json standard
node scripts/dodo-app-sandbox.mjs verify /tmp/callery-dodo-manual.json
node scripts/dodo-app-sandbox.mjs topup /tmp/callery-dodo-manual.json
node scripts/dodo-app-sandbox.mjs verify /tmp/callery-dodo-manual.json
node scripts/dodo-app-sandbox.mjs cancel /tmp/callery-dodo-manual.json
```

The diagnostic finds the offer version in the published Dodo catalog and checks that the product belongs to the configured test business and brand. Complete each hosted checkout at the test-mode URL stored in the private state before its `verify` step. The initial subscription check compares the native payment and billing cadence with the original paid coverage and confirms the purchased storage and transcription allowances. If a request was interrupted or returned an operation without a URL, run `resume` with the same state file to recover the saved operation. Keep that file private. Use a second state file and run `checkout`, `verify`, `mandate`, `verify`, and `auto` to check the first automatic charge from a zero balance. Run `auto` again after the worker has received the charge confirmation and signed delivery, if necessary. The diagnostic verifies the provider payment and automatic webhook for paid checkout and funding. Production, account migration, and real renewal timing each require separate acceptance. [Dodo sandbox testing process](https://docs.dodopayments.com/miscellaneous/testing-process)

For cancellation acceptance, leave a recording and positive available credit in the isolated fixture before running `cancel`. The command verifies that Dodo schedules cancellation for the existing paid-through date and that Callery still allows paid usage. After that date and normal worker processing, run `node scripts/dodo-app-sandbox.mjs verify-cancel /tmp/callery-dodo-manual.json`. It checks the signed terminal event and the exact subscription and payment history, confirms paid access ended, and verifies the saved wallet and recording entries are still present. [Dodo subscription webhook events](https://docs.dodopayments.com/features/subscription#webhook-events-by-transition)

To verify repeated automatic purchases, use the same threshold-only mandate with its USD 5 daily and USD 10 monthly limits. After verifying the first charge, consume its credit through normal fixture usage. Allow the next automatic charge on a later UTC day in the same month. Run `verify-auto-repeat <state-file>` after both confirmations. It checks the two separate native payments and signed deliveries, the order of settlement, and exactly USD 10 in wallet principal and monthly cap usage. [Sandbox diagnostic](../scripts/dodo-app-sandbox.mjs)

Use a fresh verified subscription fixture with automatic funding off to exercise the Lifetime conversion. Publish a Lifetime test offer, then run `lifetime` with the same private state file. Complete its hosted checkout and run `verify` to check the signed payment delivery and saved conversion. Run `verify-lifetime` after Dodo ends the source subscription to confirm that Lifetime started after the final paid period and opened no recurring allowance.

**Switch to Lifetime** in Billing & Plans is available for eligible Dodo Test Mode subscriptions. The customer reviews the fixed published Lifetime price before tax, the end date of the current paid period, the Lifetime usage rates, and the storage estimate. The accepted price is a one-time purchase with no subscription credit or refund because the subscription remains usable through its full paid term. A failed or unresolved checkout leaves the subscription in place. After confirmed payment, Callery requests cancellation at the next billing date and reconciles any renewal already collected. A verified later renewal extends the paid period before Lifetime starts. Callery waits for the provider to confirm the subscription has ended, for the completed renewal history, and for accepted source uploads to clear. The wallet, existing usage receipts, and accepted transcription reservations carry forward. The prepaid overage setting carries forward and automatic top-ups turn off at conversion. A staged conversion payment that survives erasure stays in financial review until a full matching refund is verified. [Checkout API](https://docs.dodopayments.com/api-reference/checkout-sessions/create) [Dodo subscription cancellation](https://docs.dodopayments.com/api-reference/subscriptions/patch-subscriptions)

Use `DODO_PAYMENTS_TEST_PLAN_CHANGES_ENABLED=true` to test plan changes at renewal. Upgrades and downgrades require unchanged retail usage rates and a renewal that aligns with the app's usage boundary. The customer keeps their current plan through the paid period. The target payment at renewal must be verified before the new allowances take effect. Accepted work retains its original terms. [Dodo scheduled plan changes](https://docs.dodopayments.com/api-reference/subscriptions/change-plan)

Test accounts can schedule monthly-to-annual, annual-to-monthly, and eligible annual-to-annual changes at the paid renewal boundary. The quote shows the full target price before tax and the renewal date. Dodo attempts the target payment in place of the source renewal. If that payment fails, Dodo cancels the change and renews the source plan through its normal retry flow. Callery verifies the full target paid period before switching. Annual plans still open one allowance window per month. [Dodo proration and billing-interval rules](https://docs.dodopayments.com/developer-resources/subscription-upgrade-downgrade#proration-modes)

The same sandbox flag shows **Estimate immediate upgrade** on eligible higher plans with the current interval and usage rates. It displays the positive prorated amount with tax through the current paid period and preserves any renewal quote. A reviewed Test Mode deployment can collect the exact approved USD amount through a manual invoice. Callery confirms the payment before switching the subscription without another charge or a change to its renewal date. [Dodo draft invoice API](https://docs.dodopayments.com/api-reference/invoices/create-invoice) [Dodo plan-change API](https://docs.dodopayments.com/api-reference/subscriptions/change-plan)

Before enabling paid immediate upgrades, use a disposable Dodo Test Mode customer and paid subscription to verify the following.

- Create a standalone one-time USD draft with manual collection and reminders disabled. Finalize it with its current row version and `send: false`. Verify the approved gross, tax and currency on the issued invoice, on the hosted payment page, and on the one successful attached card payment. Verify the saved merchant and brand and zero provider wallet credits.
- Read the hosted link from Dodo and record its origin and expiry. Confirm the link expires within the app's approved payment window. Void a separate unpaid invoice and confirm its link can no longer take payment. Dodo's invoice API does not promise a hostname or let Callery set the link lifetime. The app accepts only `https://test.checkout.dodopayments.com` and `https://test.customer.dodopayments.com`. Keep paid upgrades disabled if the observed invoice origin or expiry cannot be verified.
- After the paid invoice, switch the disposable subscription with `do_not_bill`. Verify the exact target offer and recurring price, the same original renewal date, and no additional payment, invoice, credit or refund for the switch.

Record the reviewed results in `DODO_PAYMENTS_TEST_IMMEDIATE_UPGRADES_ACCEPTANCE_JSON` with `schemaVersion` 1, `scope` containing provider `dodo`, environment `test` and the exact `merchantAccount`, the test `appOrigin`, `paymentBrandId`, observed `hostedInvoiceOrigin`, ISO timestamp `reviewedAt`, and a private `evidenceReference`. Set the five reviewed `checks` entries to true when the corresponding behavior has been verified. They are `fixedUsdGross`, `manualCollectionOnly`, `hostedDeadlineAndVoid`, `scopedCashSettlement`, and `noChargeSwitchSameRenewal`. Keep payment links and credentials out of the record. Paid upgrade enrollment also requires `DODO_PAYMENTS_TEST_PLAN_CHANGES_ENABLED=true`. Keep the review record available while enrollment is paused so outstanding upgrades can settle. [Dodo hosted invoice behavior](https://docs.dodopayments.com/features/invoice-based-billing#the-hosted-invoice-page) [Dodo Test Mode checkout](https://docs.dodopayments.com/developer-resources/checkout-session#api-response) [Dodo Test Mode customer portal](https://docs.dodopayments.com/features/customer-portal)

Use `DODO_PAYMENTS_TEST_RENEWAL_RETRY_ENABLED=true` in an isolated test deployment to review overdue subscription payments from Settings → Billing & Plans. Callery shows the amount and coverage dates from the open invoice before the customer confirms one manual retry with the saved payment method. A queued provider retry takes precedence. If the result is uncertain, Callery checks the existing invoice and its payment attempts. The payment portal remains available for eligible payment-method recovery when a Callery retry is no longer pending. [Dodo manual retry state](https://docs.dodopayments.com/api-reference/payments/retrieve-retry-state) [Dodo retry payment](https://docs.dodopayments.com/api-reference/payments/retry-payment)

For a verified fixture checkout, run `renewal <state-file>` to record the current paid boundary. Run `verify-renewal <state-file>` after the next collection. For a scheduled change, run `schedule <state-file> <plan>`, then `confirm-schedule <state-file>` and `verify-schedule <state-file>` after the paid boundary. Use separate fixture state files for incompatible scenarios. These checks require full-price native payment evidence and signed inbox delivery and reject duplicate collections at the boundary. [Sandbox diagnostic](../scripts/dodo-app-sandbox.mjs)

For a failed renewal on a separate fixture, record the original paid boundary with `renewal`. After the decline, run `verify-renewal-decline <state-file> <failed-payment-id>` and `preview-renewal-retry <state-file>`. When a manual retry is available, run `confirm-renewal-retry <state-file> <gross-cents>` once for the reviewed invoice amount. `verify-renewal-retry <state-file>` checks the attempt history, signed delivery and access after the retry. `resume <state-file>` checks an uncertain submission. Keep the original paid boundary for this scenario. A portal card update can settle the invoice automatically, so use `verify-renewal` to verify that path. [Sandbox diagnostic](../scripts/dodo-app-sandbox.mjs)

`node scripts/ci-acceptance.mjs --billing=true --dodo-only` checks a fresh managed deployment with disposable MongoDB and object storage, a synthetic Dodo transport, and no Stripe credentials. It verifies unpublished checkout refusal. In Chromium, an admin reviews an offer, sees a mismatched amount rejected, and publishes the matching product and terms. The driver uses that publication for subscription checkout and a separate USD 5 deposit through authenticated HTTP, signed webhooks, and the billing worker. Before funding the wallet, the driver uploads a WAV through the recording API, retries with the same idempotency key, and verifies one final object and one included storage increment with a zero charge. A second signed-in customer receives a 404 for the owner's purchases and has no prepaid statement. Chromium verifies the paid plan, storage meter, included allowances, wallet statement, and separate overage and automatic funding consent. The driver verifies a refund, then two distinct USD 5 automatic purchases. Normal weighted transcription accounting uses the included allowance and consumes each wallet block before the next attempt. The USD 10 caps prevent a third charge. Disabling automatic funding revokes the mandate. An early renewal stays pending until settlement, stages the next term once after payment, and records a full refund without changing the current paid-through date, allowance, usage, or wallet. Replayed webhooks and later cancellation preserve the original paid-through date. A separate customer with expired coverage can review a restart after confirmed cancellation, with top-ups and overage unavailable. Opening the offer creates no purchase. Hosted Dodo payments and its customer portal still require the provider sandbox. [CI acceptance](../scripts/ci-acceptance.mjs)

For immediate upgrades, run `immediate <state-file> <plan>` to save the exact quote. Confirm the reviewed gross in cents with `confirm-immediate <state-file> <gross-cents>`, complete the hosted payment, then run `verify-immediate <state-file>`. The diagnostic verifies the linked invoice and card payment, the original renewal date, and the absence of a second charge for the switch. The prior section describes the Test Mode acceptance record needed to enable this flow. [Sandbox diagnostic](../scripts/dodo-app-sandbox.mjs)

For a paid invoice without a Dodo payment reference, run the read-only zero-cash renewal report with `--subject`, `--merchant`, `--invoice`, and the matching `--environment`. It checks the saved renewal boundary, the exact USD offer, and confirmed discount or credit coverage. Dodo documents payment-less finalization for invoice-led billing. The report records `invoice_origin_unverified` because invoice detail alone does not distinguish a standard renewal from a plan-change invoice. Keep those cases in review until the renewal origin is confirmed. [Zero-cash report](../scripts/dodo-zero-cash-renewal.ts) [Dodo invoice-based billing](https://docs.dodopayments.com/features/invoice-based-billing)

When a Dodo subscription has definitively ended, **Choose a plan** in Billing & Plans lets an eligible customer purchase a fresh recurring offer. Callery rechecks the former subscription and its payment history before opening checkout, again before resuming a saved payment link, and before applying the verified new payment. The new coverage must begin at or after the end of the former paid period. The existing wallet and accepted usage carry forward. Automatic funding turns off at the handoff, and the customer can authorize it again. Old-contract payment and reversal events are journaled against the former contract.

On an isolated fixture with a verified ended subscription, run `replacement <state-file> <plan>`. Use `resume <state-file>` to recover a saved checkout, complete the hosted payment, and run `verify <state-file>`. The diagnostic checks the archived source, the new paid subscription, and the carried wallet totals. [Sandbox diagnostic](../scripts/dodo-app-sandbox.mjs)

In Test Mode, verify a terminal subscription with no collectible renewal, a failed renewal that still has a retry or an open invoice, and a failed renewal with a verified void invoice. Check receipt delivery, the old paid-through date, the first new paid date, a single new subscription, the preserved wallet balance, and late source events. If the source payment history is incomplete or an old invoice cannot be verified, resolve it before opening replacement checkout. If a confirmed old payment conflicts with a paid replacement, Callery schedules cancellation of the new subscription and keeps the new payment for operator review. Verify the actual behavior of hosted subscriptions as the invoice list endpoint covers invoice-led billing. [Dodo subscription detail](https://docs.dodopayments.com/api-reference/subscriptions/get-subscriptions) [Dodo invoice list](https://docs.dodopayments.com/api-reference/invoices/list-invoices)

## Live Dodo readiness

On the canonical app origin `https://app.getcallery.com`, `DODO_PAYMENTS_LIVE_ENABLED=true` activates the live connection for its configured Dodo business, brand, live API key, and live webhook signing key. Publish the commercial offers and verify each live product binding for that scope. A Dodo-only deployment can run this path without Stripe credentials.

Set `DODO_PAYMENTS_LIVE_COLLECTION_ENABLED=true` and provide the current reviewed launch record in `DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON` to open new app-initiated collection. Select `BILLING_NEW_CHECKOUT_PROVIDER=dodo` when ready to route eligible new accounts to Dodo. The launch record uses schema version `1` and engine `local_prepaid`, and identifies the live scope, app origin, brand, active publication ID, complete offer-version-to-product bindings, review time, expiry, evidence reference, and every required launch check. The app rechecks that approval against the active publication and matches each new checkout against the accepted product, interval, and principal. [Launch record schema](../src/lib/billing/launch-acceptance.ts)

For each live capability, match the configured feature to the reviewed launch record.

- Manual wallet purchases use `DODO_PAYMENTS_LIVE_MANUAL_TOPUPS_ENABLED` and `DODO_PAYMENTS_LIVE_WALLET_PRODUCT_ID`.
- Automatic funding uses `DODO_PAYMENTS_LIVE_AUTOMATIC_TOPUPS_ENABLED` and a separate `DODO_PAYMENTS_LIVE_MANDATE_PRODUCT_ID`.
- The restricted customer portal and supported plan changes use `DODO_PAYMENTS_LIVE_PORTAL_REVIEWED` and `DODO_PAYMENTS_LIVE_PLAN_CHANGES_ENABLED`, respectively.

With the live connection configured, webhook receipt, payment and reversal reconciliation, invoice history, and subscription cancellation remain available while new collection is paused. Provider-scheduled renewals and already-submitted payments can still settle. The usage job reports the active environment and a collection status of `ready`, `paused`, `publication_required`, or `acceptance_required`.

The [migration workflow](../scripts/billing-migration-baseline.ts) can read a source snapshot with `--subject` or `--cohort-file`. Use `--prepare` to record a reviewed snapshot and proposed cutover boundary. Use `--verify-source` with a scoped Stripe read key to see unresolved payment, grant, wallet, or usage obligations. It can also verify a direct paid Stripe Lifetime Checkout and its ended usage-only meter subscription for review. That Lifetime result is read-only.

For a still-active recurring subscription, use `--check-active-cutover` with a review whose cutover timestamp matches the current paid-through date. This read-only report verifies the active Stripe contract, its captured invoice, and cancellation at that exact date. A period-end flag alone is sufficient only when all current billing items end together. After cancellation and final settlement, prepare a fresh source review and run `--verify-source` before authorizing Dodo checkout. [Stripe cancellation timing](https://docs.stripe.com/billing/subscriptions/cancel)

Once Stripe already shows cancellation at the verified paid-through date, resolve open purchases and turn off Stripe automatic top-ups. Use `--stage-active-cutover` to record that boundary in Callery and pause new Stripe checkouts, top-ups, plan changes, and portal sessions. The customer keeps paid access through the boundary, and accepted Stripe work can settle. The staging report distinguishes outstanding meter and wallet settlement from conflicts that prevent staging. The command only writes to Callery. Stripe dashboard actions and previously issued portal sessions can still change the source, so final verification checks the same contract, original paid interval and any later invoices.

Dodo also offers a support-assisted saved-card import with a processor-to-processor export. The import can schedule future Dodo collection and leaves Stripe subscriptions active until the merchant ends them. This runbook uses a fresh paid Dodo checkout after Stripe closure is verified. [Dodo assisted subscription migration](https://docs.dodopayments.com/miscellaneous/subscription-migration)

For a cleared source, `--authorize` verifies the evidence again and pins one published Dodo offer. A new checkout must start within 30 minutes. An existing checkout can continue to settle from verified payment evidence after that window. Dodo takes over only after payment covers the destination period. The same database update retains Stripe’s historical contract and retires its checkout links and automatic collection settings. Late Stripe refunds, disputes, and financial events go to the `billing_retired_stripe_events` journal for review against the old Stripe account.

For a positive Stripe wallet, review a cutover timestamp in the future after the old subscription and its paid service have ended. Run `--arm-wallet-retirement` for the current review and the exact Stripe account and mode. The command verifies the original captured payments, final usage invoices, local balance, and remaining Stripe credit before it records approval. It returns the specific grants to retire. Keep that output private.

Retire only the listed grants in Stripe and wait for the Stripe ledger to reflect the retirement. After the reviewed cutover time, run `--verify-source` again. Authorization needs fresh proof that the retired grants have zero Stripe balance and the same local wallet credit is still available. The Dodo handoff reuses that balance without creating a second deposit. If grant retirement misses the boundary, review a later cutover against the same source snapshot. An account with unresolved usage or unproven source balances needs reconciliation before authorization. [Stripe credit grant lifecycle](https://docs.stripe.com/billing/subscriptions/usage-based/billing-credits)

Rehearse interrupted cutover against a disposable MongoDB instance. The test uses synthetic Stripe and Dodo responses, takes a BSON backup after the paid handoff is recorded and before the payment and event workers acknowledge it, then restores into a separate database. Replay must recover the same payment and wallet, and a repeated renewal delivery must preserve consumed allowance. The test creates and removes its own temporary databases. Use the deployment's approved snapshot and restore procedure for a live cutover.

```bash
VOSIFT_TEST_MONGODB_URI=mongodb://127.0.0.1:33889/callery_cutover_rehearsal \
  pnpm exec tsx --test --test-name-pattern 'interrupted Stripe' \
    --import ./src/test/env-test-setup.ts src/lib/billing-runtime/stripe-source-clearance.test.ts
```

Use `--apply-lifetime` for a verified direct paid Stripe Lifetime Checkout or supported positive-cash invoice conversion after its usage-only contract and final usage window have ended. Provide an existing Dodo customer from the matching mode and merchant. The Dodo customer metadata must contain `callery_lifetime_owner` set to the reviewed snapshot's `accountKey`. The command verifies that mapping, the published Lifetime offer, the original Stripe payment, and any carried usage credit. Invoice conversions also require the original applied operation, an exact paid invoice allocation and a matching captured charge. The command transfers existing ownership and balance without a checkout, deposit, or recurring allowance. Keep zero-payment and ambiguous conversions in review. [Dodo customer details](https://docs.dodopayments.com/api-reference/customers/get-customers-1)

Open **Settings → Billing & Plans** to start an authorized migration. The app shows the approved offer and its checkout deadline. Sign in and return to Billing & Plans to resume an existing checkout after closing the payment page. The new plan activates when the app verifies payment and the approved source handoff.

Billing history shows current Dodo payments and, when the original Stripe connection can still be verified, archived Stripe invoices and usage-credit purchases. Those sections are paged independently. Keep a merchant-scoped Stripe read key available during migration. If an original deposit is later refunded, Callery reconciles the confirmed refund with the original wallet deposit, preserves credit reserved for accepted work, and records any disputed or already-spent amount for review. The usage job rechecks pending refunds and reserved amounts while Stripe reconciliation is configured.

For a retired Stripe invoice in review, use the invoice settlement command in `preview` mode with `--subject`, `--authorization`, `--merchant`, `--environment`, and `--invoice`. Use a mode-matched restricted `STRIPE_MIGRATION_READ_KEY`. Review the outcome and amounts, then apply the same parameters with `--expected-proof` and `--confirm`. Apply rechecks the evidence and updates only the linked journal entries. Unsupported customer-balance or outside-provider entries and unresolved disputes stay in review. [Stripe invoice settlement command](../scripts/settle-retired-stripe-invoice.ts) [Invoice payments](https://docs.stripe.com/api/invoice-payment) [Stripe credit notes](https://docs.stripe.com/api/credit_notes/object)

Prepaid accounts also have a **Usage statement** in Billing & Plans. It shows posted wallet deposits and reversals, settled weighted transcription, released transcription holds, and storage charged per usage window. Older reversals without a verified date stay on their original deposit row.

## Customer prices and usage

The app measures usage, allocates included allowances, reserves prepaid retail credit and reports chargeable quantities. Stripe aggregates those quantities and applies its published Prices. Standard, Pro and Lifetime share the same accounting pipeline; Lifetime has a separate usage-price pair and permanent purchase proof.

The amounts and allowances below are [installation defaults](../src/lib/installation-defaults.ts), not proof of a deployed offer. Imported, published catalog snapshots determine the prices and allowances offered by an installation; initialization does not overwrite an existing catalog.

| Plan | Base purchase | Monthly included resources |
| --- | --- | --- |
| Standard | USD 10/month, collected in advance | 60 weighted minutes and 2 GiB |
| Pro | USD 20/month, collected in advance | 120 weighted minutes and 5 GiB |
| Lifetime | USD 250 once | None |

Lifetime has no monthly hosting minimum. All Lifetime usage and recurring overage require prepaid credit. Fully included processing requires entitlement, verified paid service and allowance, not a usage wallet or provider-expense reserve. An active subscription or draft renewal invoice alone cannot open a new included allowance. Annual paid service covers its monthly usage windows; if its base renewal falls inside a monthly usage window, new work pauses at the unpaid base expiry without resetting that usage window. Awaiting payment confirmation returns `billing_sync_pending`; accepted work can still finish and the pending state alone never starts media deletion. Published retail prices are business decisions: the application has no profit targets, provider-cost publication gates or monetary operator budgets.

Round verified audio duration up to 15 seconds, then apply the provider weight:

| Provider/model | Weight | Initial recurring price per actual minute | Maximum recording duration |
| --- | --- | --- | --- |
| Soniox `stt-async-v5` | 1× | USD 0.01 | 300 minutes |
| Gemini `gemini-3.5-transcribe` | 3× | USD 0.03 | 30 minutes |
| ElevenLabs `scribe_v2` | 5× | USD 0.05 | 600 minutes |

These are the approved managed models and weights in the [application catalog](../src/lib/stripe/catalog.ts); other models and OpenAI-compatible transcription are unavailable under managed billing. Every managed provider has a 2 GiB file limit. Self-hosted provider and multiplier settings follow their separate installation policy.

A minute of ElevenLabs audio consumes five weighted minutes, or 20 weighted 15-second blocks. Included units produce no chargeable meter event. Summary, transliteration and embedding are bundled; enrichment retries reuse the saved transcript and receipt. Only a separately requested new transcription creates new audio usage.

Recurring plans retain the positive-overage recording minimum, derived from the published Price in integer blocks. Initially it is four blocks, exactly one cent. Minimum blocks never consume additional allowance. Lifetime has no recording minimum.

Storage is the monthly peak above allowance, measured in milliGiB (GiB = 2^30 bytes). Deletion does not reduce the period's chargeable peak. Renewal charges retained excess storage again. Initial recurring storage is USD 0.20/GiB. Conversion assigns only additional chargeable peak units to the new Price; it does not replay an already billed peak.

Free Trial is one-time: 10 weighted minutes, 100 MiB and one fixed 30-day expiry. Login, calendar boundaries, reassignment, cancellation and upgrades do not replenish it. There is no hidden per-user dollar cap or shared subsidy budget. Internal may be assigned by an administrator to any user, without granting administrative permissions: it is free and Stripe-independent, with unlimited cumulative transcription/AI and 1 TiB storage. Custom retains its assigned quotas, features and expiry. Actual debt, disputes, account restrictions and an already-owned purge remain separate from plan assignment.

## Set up and publish Stripe billing

1. Run `pnpm db:init --dry-run`, inspect structural conflicts, then run `pnpm db:init` to add missing templates and indexes. Initialization preserves existing settings, custom plans, Stripe mappings, users and financial history. It creates no paid ownership, wallet funds, grants or published catalog.
2. Configure the server-only Stripe secret key, separate payment/meter webhook signing secrets, a restricted portal configuration, working email, private storage, verified upload-size enforcement/lifecycle rules and authenticated reconciliation cron. Hosted Checkout/invoice/portal flows do not need a browser publishable key.
3. Create Standard/Pro licensed monthly base Prices, a one-time Lifetime base Price and the four usage meters/Prices below. Initial recurring Checkout uses explicit flexible billing, collects the base price, then adds monthly meters through durable post-payment setup. Processing requires confirmed payment and verified meters.
4. Import a complete catalog in the admin Plans area. Review authoritative amounts, units, provider weights, allowances and minimums. Structural validation checks Stripe account/mode, currency, intervals, raw ingestion, aggregation and exact immutable mappings. It does not require provider-cost policy, external cost contracts, profitability figures or expiring cost attestations.
5. Publish through the atomic active-version pointer. Draft edits and webhooks never publish automatically. Live mode additionally requires reviewed payment, metering, accounting, upload/storage, processing-limit and recovery acceptance for the exact account/catalog/Prices.

| Family | Event name | Aggregation | Unit |
| --- | --- | --- | --- |
| Recurring audio | `transcription_weighted_blocks_v2` | SUM | Integer weighted 15-second blocks |
| Recurring storage | `storage_peak_milligib_v2` | LAST | Integer cumulative chargeable milliGiB |
| Lifetime audio | `transcription_weighted_blocks_lifetime_v2` | SUM | Integer weighted 15-second blocks |
| Lifetime storage | `storage_peak_milligib_lifetime_v2` | LAST | Integer cumulative chargeable milliGiB |

Use customer key `stripe_customer_id`, value key `value`, no `event_time_window`, positive USD monthly per-unit Prices, and no free tiers or quantity transforms. Initial recurring rates are `0.25` cents/block and `0.02` cents/milliGiB. Choose Lifetime rates explicitly in Stripe; the app does not derive them from provider costs. Annual base offers retain twelve monthly allowance windows; publishing an annual offer remains an explicit business pricing decision.

Pricing pages, estimates, settings and quotes read the same published snapshots. Accepted work pins its original tariff. Historical snapshots remain resolvable after a Stripe Price is archived. Changing a Product's default Price does not update existing subscriptions.

## Prepaid credit and processing limits

Top-ups accept USD 5–1,000 per payment. Only authoritative payment confirmation creates a paid Stripe Billing Credit Grant and local wallet credit, exactly once. New grants use `scope.price_type = 'metered'` on dedicated app-owned customers. They cover recurring usage, Lifetime usage and replacement usage Prices, while excluding licensed base purchases and the Lifetime purchase. The app validates that those customers contain only approved application subscriptions. Taxes can still require separate payment. [Stripe credit grants](https://docs.stripe.com/api/billing/credit-grant/create)

Recurring customers must also enable **Pay per usage** in **Settings → Billing & Plans** before exceeding included allowances; adding wallet credit alone does not enable it. Free Trial cannot enable overage. Lifetime enables separately billed usage as part of setup and conversion; its usage billing is managed or canceled through the restricted portal rather than the recurring-plan overage switch.

Auto-top-up is off until the customer explicitly enables an amount, threshold and daily/monthly limits. Cancellation preserves unused credit for a future return and stops further automatic top-ups. Plan-change credits never create usage-wallet credit. Unspent prepaid deposits remain customer liabilities, not new usage revenue.

The atomic retail ledger subtracts reservations and earned, uninvoiced usage immediately. Concurrent recordings reserve included allowance in acceptance order and retain those assigned quantities on completion. A failed recording releases its reserved allowance for future jobs; it does not retroactively reprice another accepted recording. The allowance-consumed counter is separate from total processed weighted audio. Exact Stripe prices use BigInt decimal strings at 10^-12 cents; settled cash uses integer USD microdollars. Fractions accumulate per period and Price before invoice-line cent rounding. Temporary rounding holds are released idempotently; uploads and recordings are not individually rounded into extra charges.

New processing records an immutable execution policy: approved models, prompt versions, transcript revision, input/output envelopes and permitted attempts. It does not reserve provider expenses or processor fees from the customer's account. The app preserves full-transcript summaries with a 512-token final output, indexed transliteration with source timing/speaker metadata retained locally, and bounded embedding text.

Request size, duration, token, output, rate and concurrency limits still apply. Hidden SDK retries are disabled; each planned call permits one normal attempt and at most one additional attempt. Completed responses and checkpoints are saved together and reused after a crash. An uncertain submitted call requires reconciliation before another attempt. New enrichment-only continuation does not retranscribe audio or require historical cost-funding proof.

Search and exports have no expense-budget admission. Exports reuse immutable content revisions, permit at most one fresh full archive per account per 24 hours, expire seven days after completion and use 15-minute download URLs. An eligible failed archive can be resumed once through **Retry export**, preserving its original fresh-export window; see [exports](user-guide.md#exports). Uploads retain quota, staging-byte, session, rate and actual-size checks. Direct uploads require verified signed-length enforcement; other paths use bounded streaming. Sessions last 24 hours and signed upload links 15 minutes; ingestion cron expires and cleans abandoned sessions. Separately configure bucket lifecycle rules to expire `_staging/` objects and abort incomplete multipart uploads after 48 hours. The application and bundled bucket initializer do not install those provider-side rules.

The optional audited `processingPaused` setting defaults to false and pauses provider work manually. It is not a monetary limit. Provider configuration, provider quota, manual pause and insufficient customer credit have distinct remedies. Missing cost tables or expired legacy expense reviews do not block new processing, publication or checkout. No operational pause/configuration failure starts customer nonpayment recovery or media deletion.

Operational records retain provider/model, duration, tokens, attempts, failures, latency and storage bytes. Unknown provider charges remain unknown. Review costs and available alerts in provider dashboards; there is no in-app profitability report or replacement spending-cap engine. Prepayment prevents unpaid retail consumption; it does not establish profitable prices.

## Plan changes and scheduled price updates

Upgrades and recurring-to-Lifetime conversion take effect immediately after authoritative payment. The hosted adjustment invoice uses normal Stripe unused-time proration, discounts and taxes. There is no new provider-expense credit cap or retention adjustment; new quotes use `stripe-proration-v1` and `retainedCreditMinor: 0`. A paid hosted service line replaces, rather than duplicates, the obsolete native unused-service credit on a later switch.

The old paid plan remains usable during failed payment, abandoned Checkout or bank verification. After confirmed payment, fulfillment drains accepted accounting, verifies meter delivery and changes the target without a second proration. Preserve consumed allowance and the usage window. Payment races, duplicate-credit attempts, source-contract changes and erased accounts still require authoritative reconciliation. Older already-accepted operations retain their quoted terms; unaccepted stale quotes need refreshing.

Downgrades take effect at renewal without an immediate refund. Customers may cancel a scheduled downgrade. A successful upgrade cancels its pending downgrade while preserving applicable notified usage-price changes; failed upgrades leave the existing schedule intact.

For a routine price change:

1. Create replacement immutable Stripe Prices and import a complete draft; keep physical units and provider weights unchanged for ordinary repricing.
2. Review and publish. New customers use the published terms. Existing customers receive successful email and in-app notice before activation at the first monthly usage boundary at least 30 days later. Existing base contracts remain unchanged unless the customer requests a plan change.
3. The app's single owned Stripe Subscription Schedule combines renewal downgrades and noticed usage-price changes at each boundary. Stripe executes the phase; signed webhooks and reconciliation verify the authoritative items, prices, dates and customer identity.
4. Before opening a new usage period, adopt its plan, allowance and tariffs, then persist exactly one retained-storage baseline. Simultaneous downgrade/repricing uses the new allowance and rate together. Accepted callbacks retain their original period/tariff. [Stripe schedules](https://docs.stripe.com/billing/subscriptions/subscription-schedules)

New broad metered grants need no routine expiry/reissue or scope rollover for replacement Prices. Legacy exact-price grants and interrupted old transfers retain narrow recovery only. An unproved transition returns retryable `billing_sync_pending`; never discard, duplicate or silently re-create credit.

Existing public payment routes remain:

- `POST /api/stripe/checkout`
- `POST /api/stripe/plan-change/preview`, `POST /api/stripe/plan-change`, `GET /api/stripe/plan-change/:id` and `DELETE /api/stripe/plan-change`
- `POST`, `PATCH` and `GET /api/stripe/usage-topup`
- `GET /api/stripe/billing/status`
- `GET /api/stripe/invoices` and `POST /api/stripe/portal`
- `POST /api/stripe/lifetime/resume` to restore a Lifetime owner's usage billing

Plan-change responses expose `timing: immediate | period_end`, scheduled status and authoritative effective dates. Processing availability is separate from billing eligibility. The dedicated portal allows payment methods, invoices and period-end cancellation with `proration_behavior=none`; disable portal subscription/customer-detail updates so it cannot bypass app plan-change coordination.

## Recovery, webhooks and launch acceptance

Authoritative payment failure, terminal cancellation or verified insufficient retained-storage credit stops new chargeable work and starts the existing 30-day recovery window. An expired Free Trial also enters recovery, with the deadline measured from its fixed trial expiry. Warn on days 0, 23 and 29; permit reads and one cached recovery export. Recovery archives still follow export expiry and availability rules; if that archive becomes unavailable, individual recording downloads remain available until purge. Login/export never extend retention. Authoritative funding may restore service before purge. Lifetime ownership survives media deletion. Provider expenses, manual pauses and configuration failures never authorize deletion.

Account erasure removes personal content without waiting indefinitely for payment. Minimal financial tombstones retain late callbacks, usage, debt, disputes and idempotency. Settled financial records may be pruned after 90 days; unresolved operations remain retained. Preserve immutable old receipts and genuinely uncertain settlement. Known expense-only reviews are historical evidence, not new retail admission restrictions.

Register HTTPS `/api/stripe/webhook` with `STRIPE_WEBHOOK_SECRET`, and `/api/stripe/meter-webhook` with its separate `STRIPE_METER_WEBHOOK_SECRET` for signed asynchronous meter errors. Reconciliation checks prior/current subscription debt, missed payments, refunds/disputes, invoice voids and credit notes. An optional unpaid upgrade invoice is not debt for previously delivered service.

The payment endpoint accepts snapshot events; the separate meter endpoint accepts thin notifications for `v1.billing.meter.error_report_triggered` and `v1.billing.meter.no_meter_found`, then fetches their full events. Configure both destinations for the same Stripe account and mode. The payment handler's event families cover Checkout completion/failure/expiry, subscription lifecycle, invoice payment/finalization/voids, automatic top-up payment success, credit-grant updates, refunds/disputes, credit notes, customer deletion and catalog changes; use the event cases in the [handler](../src/app/api/stripe/webhook/route.ts) when configuring the destination. Unhandled event types have no event-specific fulfillment handler, so HTTP 200 alone does not prove that the required events are subscribed.

Configure 72-hour cycle-invoice finalization grace in Stripe; the application does not set this account policy automatically. Verify meter processing, raw quantities, frozen rates, invoice rounding and per-line grant debits; HTTP acceptance alone is insufficient. Retry identical immutable meter events only within their safe retry window. Older ambiguous or finalized-period events require review, never retimestamping or synthetic catch-up charges.

Schedule authenticated cron with `Authorization: Bearer <CRON_SECRET>`:

- `/api/cron/process-usage`: payments, schedules/rollouts, receipt repair, meter/invoice reconciliation, recovery and financial erasure settlement.
- `/api/cron/process-ingestion`: finalization recovery, staging expiry and multipart cleanup.
- `/api/cron/process-exports`: archive generation, recovery and expiry.
- `/api/cron/cleanup-recordings`: retention and requested erasure.

Alert on failed webhooks, delayed boundaries, rejected/ambiguous meters, unpaid debt, provider quota/errors, orphan objects and pending financial recovery. Do not configure cost-attestation renewal or operator dollar caps.

Live money collection requires reviewed schema-v2 acceptance covering the exact catalog, Stripe account/mode and Prices: invoices, grants, ordinary proration, signed meter errors, rounding, upload lengths, storage lifecycle, processing limits, concurrent accounting, plan switching, retention, scheduled price replacements and hosted plan payments. It has no provider-cost fingerprint or recurring cost-attestation expiry requirement. Never fabricate acceptance from unit mocks or illustrative provider rates.

Run unit checks, types, lint, isolated production builds and disposable Mongo/storage integration tests. `pnpm acceptance:managed` verifies fresh seed safety with isolated services and blank external keys; it is not real Stripe payment certification. `pnpm acceptance:selfhost` verifies billing-disabled behavior. Real sandbox invoices must separately prove broad metered grants across both usage families/replacement Prices, base exclusion, partial/sub-cent rounding, SCA/failed upgrades, Lifetime conversion, renewal downgrade/repricing and exactly one storage baseline.

The opt-in `src/lib/stripe/stripe-sandbox.integration.test.ts` uses process-only test credentials and isolated Stripe fixtures. The [application diagnostic](../scripts/stripe-app-sandbox.md) and [thin meter diagnostic](../scripts/stripe-thin-sandbox.md) verify deployed handlers. Keep private diagnostic state outside the checkout. Stripe CLI is optional. Distinguish automatic webhook delivery from a scoped signed replay of a real event; replay verifies recovery, not automatic delivery.

## Simplified billing verification on 2026-10-23

The shared-flow cleanup passed 840 default checks with 31 opt-in integrations skipped.
TypeScript, lint, and isolated managed/self-hosted production builds with PWA
verification also passed.
The cleanup also verifies vinext/Workers bundling and three narrow runtime checks;
full Workers deployment readiness remains tracked in [the Workers guide](cloudflare-workers.md).
All 44 browser regressions passed, including contact loading and sync, independent
settings saves, dirty-draft preservation and account/cache isolation.
Separate disposable MongoDB runs passed 105 checks for initialization, indexes, concurrent
retail/allowance reservations, unpaid-renewal admission, receipt repair and
durable execution checkpoints. No shared application database was initialized.
This run used disposable databases on a replica set; standalone Mongo acceptance
remains covered by the isolated Docker workflow rather than a local mongod run.
Real storage transport checks used temporary owned object keys and removed them
after verifying signed upload lengths, multipart completion, validation and copy
protection.

The earlier Stripe sandbox fixtures separately verified the following; the
shared-flow cleanup did not rerun real Stripe money movements:

- One USD 5 broad metered grant paid 2 cents of recurring usage, 2 cents of
  Lifetime usage and 3 cents under replacement Prices. The USD 10 base invoice
  and USD 250 Lifetime purchase remained outside that grant.
- Ordinary unused-time proration credited USD 10 of unused Standard service and
  collected USD 10 for Pro, with zero retention adjustment.
- A Stripe test clock executed a simultaneous Pro-to-Standard renewal downgrade
  and replacement usage Prices. The application refused the unpaid renewal and
  adopted the new allowance/tariffs after an actual USD 10 sandbox payment.

The real-provider enrichment fixture completed summary, multilingual
transliteration and embedding for a non-admin Internal user without a cost
policy, wallet or historical audio receipt. Repeating completion issued no new
provider calls, audio quantities or financial entries. Its disposable databases
and the owned Stripe fixtures were cleaned up.

These checks do not publish launch acceptance or certify the deployed webhook
journey. The public test origin returned HTTP 502 during this verification;
deployment configuration and shared services were preserved. Complete deployed
signed-webhook and customer-flow acceptance before enabling live billing.

Opt-in fixtures are `plan-credit-sandbox.integration.test.ts`,
`simplified-billing-sandbox.integration.test.ts` and
`enrichment-provider.integration.test.ts`. Supply test credentials only to their
processes; never store fixture keys or acceptance evidence in deployment files.

## Historical verification records

The following dated results describe earlier policies and are retained as audit history. They do not certify this simplified implementation or reinstate old cost budgets, credit caps or grant-rollover requirements.

### Sandbox verification on 2026-10-21

The public managed test deployment completed real Standard Checkout (USD 10),
a prepaid top-up (USD 5), duplicate signed payment delivery, a declined upgrade
that retained Standard access, and a paid immediate Pro conversion (USD 11.66
after the capped USD 8.34 credit) on the valid v3 fixture. Initial Checkout saved
the billing address needed by this Stripe account's later USD invoices. These
were sandbox payments.
The quantity suite separately finalized 14 invoices across seven rounding
boundaries and both tariff families:

| Case | Recurring storage: milliGiB → cents | Lifetime storage: milliGiB → cents | Lifetime audio: weighted blocks → cents |
| --- | --- | --- | --- |
| 0 | 1 → 0 | 1 → 0 | 1 → 0 |
| 1 | 24 → 0 | 114 → 0 | 2 → 0 |
| 2 | 25 → 1 | 115 → 0 | 3 → 0 |
| 3 | 26 → 1 | 116 → 1 | 4 → 1 |
| 4 | 49 → 1 | 230 → 1 | 6 → 1 |
| 5 | 50 → 1 | 231 → 1 | 7 → 1 |
| 6 | 51 → 1 | 232 → 1 | 8 → 1 |

Every recurring audio case used the four-block, one-cent recording minimum.
Each usage line's grant debit matched the rounded amount; a USD 1 one-off
control remained outside the usage grant. The primitive grant expiry/reissue
test carried exactly USD 9.99 or USD 9.98 from its synthetic USD 10 grant into
the four-price scope without creating new cash. This is distinct from testing
the application's complete scheduled price rollout. All of those quantity
fixtures were cleaned up and their unpaid control invoices voided.

Both recognized thin meter-error types arrived automatically with Stripe
signatures. Their intentionally unmatched samples changed no customer usage
rows. Separate regression tests cover matched rejection/quarantine and a
delayed sender acknowledgment. One app top-up run required a scoped signed
retry after authoritative payment confirmation lagged the Checkout callback;
another completed through automatic delivery. Neither produced duplicate
funding.

Two real unpaid upgrade invoices also verified source-plan budget recovery:
each was voided, its PaymentIntent canceled with zero received, and USD 8.34 of
held base credit released. The source Standard entitlement, allowance window,
paid principal, revenue and wallet were preserved. The newly admitted test cost
reservation was released before any provider call. Both uninterrupted
cancellation and interrupted cleanup through the existing confirmation API
passed without repairing financial records manually. Stripe kept the void
invoice's default InvoicePayment link open; its canceled PaymentIntent supplied
the terminal payment proof.

The test uncovered and fixed a fresh-installation interaction: blank template
Price IDs could match an unpriced retention line and classify Pro funding as
Lifetime. Funding now requires valid nonempty original Price IDs and the frozen
hosted line role, with each principal line counted once. The affected sandbox
account and its USD 11.67/USD 8.33 result were retired rather than editing its
funding history.

Sequential hosted changes also exposed Stripe's native credit basis: the
subscription still referenced the original Standard debit after the separately
paid Pro invoice. Later quotes now use the verified paid service line, original
dates and funding provenance, replacing that obsolete native credit rather
than adding another credit. A real v3 Pro → Standard → Pro sequence verified a
negative USD 8.14 downgrade invoice and the same USD 8.14 carried customer
credit. The next upgrade totaled USD 9.99 and collected USD 1.85 after that
credit. Only the USD 1.85 new cash created new paid principal; the prepaid usage
wallet was unchanged throughout both switches.

A subsequent Lifetime conversion paid USD 230.66, with a capped USD 19.34
credit and USD 0.64 retention adjustment. After an initial browser timeout, the
ordinary hosted payment resumed through Confirm Payment and Stripe's normal
test-issuer approval. The documented 3220 card produced an authoritative
authenticated 3DS challenge. While the PaymentIntent required action, Pro
remained active and usable and Lifetime ownership was still ungranted. Confirmed
payment then granted immediate Lifetime ownership through the invoice proof.
The same usage subscription retained only the two Lifetime meters, removed the
licensed base item and provided no recurring allowances. The application
diagnostic completed successfully; abandoned verification remains a separate
untested case.

The conversion preserved the monthly period identity, dates, consumed quantity
and storage peaks; this fixture had zero consumption and retained storage.
Local prepaid funding and spending were unchanged. Stripe balance transactions
confirmed the original USD 5 remained available in an active grant scoped to
all four usage prices, including both Lifetime prices. The Lifetime
`invoice.paid` handler required a scoped signed retry of the real event after
another webhook had already activated the profile. This proves retry recovery
and idempotent fulfillment; it does not establish successful automatic processing
of that particular event.

Four payment receipts that had failed during account-lease contention were
retried sequentially using signed copies of this fixture's actual Stripe
`invoice.paid` and `invoice.payment_succeeded` events. All returned HTTP 200 and
reached processed state. Total cash principal, recognized revenue and cost,
prepaid balance, Lifetime entitlement, usage period and meter IDs were unchanged;
only the ordinary verification timestamp refreshed. The owned fixture cleanup
then removed its Stripe customer and authentication credentials, canceled its
subscriptions and expired its grants. Its disabled application profile and
financial journals remain available for reconciliation.

The latest local check completed with 578 tests passed and 24 skipped, followed
by four dependency checks and twelve release checks passed. The isolated
production build also passed. These results do not replace the outstanding
external acceptance cases below.

The published test cost policy and Lifetime rates were explicitly marked as
unmeasured sandbox fixtures, with an expiring policy. They are not measured
cost evidence or approved live offers. This record does not certify abandoned
bank verification, full app renewals, taxes/discounts, refund/dispute and
erasure settlement, price-rollout crash recovery, bucket enforcement or actual
provider/enrichment costs. Complete those acceptance cases before enabling live
billing; never copy this partial record into an all-passed launch declaration.

Read-only lifecycle inspection of the configured bucket returned HTTP 403, so
its cleanup rules were not verified. `BILLING_STORAGE_LENGTH_VERIFIED` remains
unset and managed uploads use the bounded streaming fallback. No bucket rules
were changed during this test.

### Actual-cost credit verification on 2026-10-22

The isolated real Stripe credit diagnostic paid a USD 10 source subscription,
then received USD 10 of native unused-base proration. With exactly USD 2 of
test-fixture incurred/committed costs, the production credit cap allowed USD 8
and Stripe reproduced the USD 2 retention adjustment. The frozen hosted change
invoice collected USD 12 against the USD 20 target charge. Owned sandbox
resources were cleaned up. This proves the revised credit and invoice
arithmetic, including normal hosted card verification; it does not establish
measured provider costs, application fulfillment, webhook delivery or full live
acceptance. The cost fixture is not financial evidence for a published offer.
