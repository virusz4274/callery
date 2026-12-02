# Managed billing

This reference accompanies the [managed hosting runbook](managed-hosting.md). Managed billing serves individual accounts. Use disposable databases and storage and process-only configuration for acceptance tests.

## Dodo test-mode integration

Dodo Payments handles managed checkout and payment settlement. Use an isolated HTTPS app with `NEXT_PUBLIC_ENABLE_BILLING=true` for Test Mode. Test Mode rejects live keys and both production origins. Pending and completed payments remain scoped to their original business and mode.

Provide `DODO_PAYMENTS_API_KEY`, `DODO_PAYMENTS_WEBHOOK_KEY`, `DODO_PAYMENTS_BUSINESS_ID`, and `DODO_PAYMENTS_BRAND_ID` through the test process. Create USD test products in the configured brand and publish their terms and product bindings through **Admin → Plans → Dodo test catalog**. The app verifies products before publication and assigns a stable version to each set of checkout terms. Publications are scoped to the configured business and mode.

New subscription checkout requires a published offer for the configured business and mode. Until then, the usage job reports `publication_required`. Existing accounts can use their configured settlement and recovery capabilities.

For receipts and payment-method updates, allow the test portal after reviewing **Settings → Subscriptions** in Dodo. Disable subscription changes, pauses, retention offers, and customer-initiated retries. Disable both Dodo cancellation controls so Callery can settle usage at its paid boundary before revoking the authorization. After checking the configured controls, set `DODO_PAYMENTS_TEST_PORTAL_REVIEWED=true` in the test process. [Dodo portal controls](https://docs.dodopayments.com/features/customer-portal) · [Dodo payment-method updates](https://docs.dodopayments.com/api-reference/subscriptions/update-payment-method)

Register `/api/billing/webhooks/dodo` against the same test account. Select Dodo payment, subscription, refund, and dispute events for reconciliation. A 204 acknowledges verified delivery into the inbox. The authenticated `/api/cron/process-usage` job then reads provider payment evidence and applies the verified payment exactly once. Account closure retains references needed to finish provider cancellation after erasure. [Dodo webhook event types](https://docs.dodopayments.com/developer-resources/webhooks/intents/webhook-events-guide)

Use `pnpm exec tsx scripts/billing-event-replay.ts report` with `--provider`, `--merchant`, `--environment`, and the intended `MONGODB_URI` in the command process to inspect stuck inbox deliveries. Review the reported row ID and token for a `needs_review` event. To approve another retry cycle, run the same command in `requeue` mode and pass `--row`, `--expected-review`, `--operator`, `--case` and `--confirm`. Use the same `--partition` for a discovered reversal. The inbox retains prior attempts and the operator decision, and the next normal worker run verifies payment evidence. [Inbox replay command](../scripts/billing-event-replay.ts)

## Dodo postpaid setup and acceptance

Publish monthly Standard and Pro offers with `postpaid: true`. Bind each to a distinct tax-exclusive USD recurring product with the published base price. Use no trial days, paid add-ons, meters, or Dodo credit entitlements. Callery opens Dodo's card checkout in on-demand mode and verifies the initial payment and authorization before granting service. The first base fee is paid upfront. Each renewal pays for the next month and settles collectible overage already incurred. [Dodo on-demand subscriptions](https://docs.dodopayments.com/developer-resources/ondemand-subscriptions)

For Lifetime, bind the one-time ownership product and a distinct zero-price monthly recurring product as `lifetimeUsageProductId`. Set both included allowances to zero. **Set up usage billing** collects a separate saved card authorization. Lifetime ownership has no recurring base fee. Keep payment collection and signed-webhook reconciliation enabled in the isolated Test Mode app. [Offer catalog](../src/lib/billing/offer-catalog.ts) · [Scheduled jobs](cron-jobs.md)

Customers opt in to billable overage after using included resources. Callery combines earned storage and transcription charges and collects fixed USD 5 principal blocks before tax. An accepted operation can cross USD 5. New chargeable work pauses when outstanding usage and reservations reach the threshold, or when collection is pending or needs review. Confirmed payment settles prior usage and never adds wallet credit. At the monthly boundary, Callery submits one payment for the next base plus the remaining collectible usage. A Lifetime balance below the collection minimum carries forward to a later period. Verify the actual minimum, payment-method eligibility, tax, and recovery for the enabled payment path in Test Mode. [Dodo charge API](https://docs.dodopayments.com/api-reference/subscriptions/create-charge)

### Hosted recurring proof

Use an isolated HTTPS Test Mode deployment, disposable MongoDB database named `callery_dodo_*`, private object storage, and signed `/api/billing/webhooks/dodo` deliveries. Keep the shared self-host deployment separate. Use a fresh synthetic customer with an `@example.invalid` address for each example. Use a fixture offer priced at USD 10 before tax and record the original Callery `paidThrough.start` after each checkout.

1. Complete hosted checkout. Check one USD 10 principal payment, a saved payment method on the same on-demand authorization, and the initial paid period. Enable overage from the customer account.
2. Deliver the total earned overage in the table at the published fixture rates. Let the worker settle each interim payment. Check that pending collection pauses new chargeable work and confirmed settlement reopens it. Keep the original paid boundary.
3. At that boundary let the ordinary worker run. Verify one combined renewal, the next calendar month of paid coverage, zero remaining debt, a processed signed delivery for each payment, and the complete fixture payment history. Review the Dodo receipt and Callery statement amounts with any applicable tax.

| Total overage | Interim principal | Renewal principal |
| --- | --- | --- |
| USD 3 | Zero interim payments | USD 13, including USD 3 usage |
| USD 8 | One USD 5 payment | USD 13, including USD 3 usage |
| USD 12 | Two distinct USD 5 payments | USD 12, including USD 2 usage |

Create three owner-only JSON files directly under the system temporary directory with mode `0600`. In each set `schemaVersion` to `1`, `environment` to `test`, `appOrigin` to the isolated origin, and `cycleStart` to that fixture's original paid start in UTC ISO format. Supply the exact fixture `subject`, `customerId`, `productId`, and `authorizationId`. Set `usageMinor` to `300`, `800`, or `1200`. Each of `initial` and `renewal` contains the corresponding `operationId` and `paymentId`. Include each interim payment in the `thresholds` array in collection order, with the same two fields. Use an empty array for USD 3. Keep the manifests and hosted receipts private.

Set `CALLERY_DODO_TEST_APP_URL`, `CALLERY_DODO_TEST_MONGODB_URI`, `DODO_PAYMENTS_BUSINESS_ID`, `DODO_PAYMENTS_BRAND_ID` and the Test Mode `DODO_PAYMENTS_API_KEY` in the command process. You can provide the key through an owner-only file named by `CALLERY_DODO_TEST_KEY_FILE` instead.

```sh
node scripts/dodo-postpaid-proof.mjs --check
node scripts/dodo-postpaid-proof.mjs /tmp/callery-dodo-postpaid-3.json
node scripts/dodo-postpaid-proof.mjs /tmp/callery-dodo-postpaid-8.json
node scripts/dodo-postpaid-proof.mjs /tmp/callery-dodo-postpaid-12.json
```

The verification command uses read-only exact Dodo and Callery lookups. It checks the complete payment list for the fixture, settlement amounts and scope, unchanged paid cadence, local allocation and processed signed deliveries. Its output contains aggregate evidence without customer or provider identifiers. `--check` checks local configuration without connecting. After verifying the three recurring examples, record the following separate hosted cases before live collection. [Postpaid proof](../scripts/dodo-postpaid-proof.mjs)

- Verify Lifetime ownership and saved card setup, a zero-usage month, a subminimum balance, and a paid usage-only month.
- Exercise fractional-cent usage, repeated thresholds, one operation that crosses the threshold, concurrent reservations, and a threshold payment pending at the renewal boundary.
- Exercise decline, customer action, lost responses and interrupted processing. Verify the original payment is reconciled before retry and included allowances stay available through their paid term. On a separate fixture, change the card after an authorization goes on hold. Dodo documents that a payment-method update can create a new payment for the balance. Verify the payment ID, operation metadata, signed delivery, and exact Callery allocation before enabling the Live Mode portal. [Dodo payment-method updates](https://docs.dodopayments.com/api-reference/subscriptions/update-payment-method)
- Verify duplicate and delayed signed delivery, historical refunds and disputes, cancellation, final settlement, account erasure, wrong customer/business/mode rejection, and pausing new collection while accepted evidence reconciles.

## Live Dodo readiness

On the canonical app origin `https://app.getcallery.com`, `DODO_PAYMENTS_LIVE_ENABLED=true` activates the live connection for its configured Dodo business, brand, live API key, and live webhook signing key. Publish the commercial offers and verify each live product binding for that scope.

Set `DODO_PAYMENTS_LIVE_COLLECTION_ENABLED=true` and provide the current reviewed launch record in `DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON` to open new app-initiated collection. The app rechecks the record's expiry and exact publication, then matches each new checkout against the accepted product, interval, and principal. Generate a fresh record when the active publication or enabled feature set changes. [Launch record schema](../src/lib/billing/launch-acceptance.ts)

| Record field | Required value |
| --- | --- |
| `schemaVersion`, `engine` | `1` (number), `dodo_postpaid` |
| `scope` | `provider` is `dodo`, `environment` is `live`, and `merchantAccount` is the configured business ID |
| `appOrigin`, `paymentBrandId` | `https://app.getcallery.com` and the configured live brand ID |
| `publicationId`, `bindings` | Active publication ID and its complete array of `{offerVersion, productId}` pairs. Read these from the active publication as described in the [managed hosting runbook](managed-hosting.md#set-up-and-verify-dodo-payments). |
| `reviewedAt`, `validUntil`, `evidenceReference` | ISO timestamps for the completed review and future expiry, with a private evidence reference |
| `checks` | Set `initialPayments`, `lifetimeUsageSetup`, `thresholdCharges`, `combinedRenewals`, `paymentRecovery`, `webhookDelivery`, `refundsAndDisputes`, `concurrency`, `recoveryAndErasure`, `providerIsolation`, and `rollback` to `true` after hosted verification. |
| `features` | Match `customerPortal` to `DODO_PAYMENTS_LIVE_PORTAL_REVIEWED`. Include `lifetimeUsageProductId` with the distinct zero-price monthly authorization product when publishing Lifetime. |

Live collection requires a postpaid publication and evidence for the exact threshold and combined renewal design. Leave `DODO_PAYMENTS_LIVE_COLLECTION_ENABLED` disabled until those checks pass. With the live connection configured, webhook receipt, payment and reversal reconciliation, receipt history and already-submitted payment settlement remain available while new collection is paused. The usage job reports the active environment and a collection status of `ready`, `paused`, `publication_required`, or `acceptance_required` under `provider.collectionStatus` when its reconciliation succeeds.

Review the Dodo Live Mode cart limit in **Settings → Pricing** against the largest expected checkout, combined renewal and final settlement before opening collection. Test Mode does not enforce that limit. [Dodo cart limits](https://docs.dodopayments.com/changelog/v1.125.8#5-cart-value-limits)

A customer can schedule cancellation in **Billing & Plans**. Paid access lasts through the current period. Callery settles accepted usage, revokes the authorization, and closes the contract before the customer can choose a new monthly plan. The account retains its receipt history and expired archive export access.

## Customer prices and usage

Dodo collects initial base payments and Lifetime access purchases. Callery tracks included allowances, settles earned overage in USD 5 principal blocks, and charges the next base plus the remaining collectible overage at renewal. Lifetime uses a separate usage authorization with a zero recurring base. Each accepted job keeps its original tariff, allowance reservation, and service period.

The published catalog in **Admin → Plans** defines customer prices, included allowances, and usage rates. Installation templates are setup defaults; review the published offer and checkout for purchase terms. Publish and verify offers before selling them. Free Trial grants 10 weighted minutes and 100 MiB for one fixed 30-day period. Admin-funded plans use their assigned limits independently of purchased subscriptions. [Installation defaults](../src/lib/installation-defaults.ts)

Audio duration rounds up to 15 seconds before applying the managed model weight. Soniox `stt-async-v6` uses 1×, Gemini `gemini-3.5-transcribe` uses 3×, and ElevenLabs `scribe_v3` uses 5×. Request limits also depend on the chosen model. Reusing a saved transcript for enrichment keeps its original audio receipt. [Managed processing catalog](../src/lib/billing/catalog.ts)

Storage uses the monthly peak above allowance, measured in milliGiB. Deletion frees current capacity and does not lower an existing peak. Retained excess storage contributes to the next eligible usage window. Customers can opt into extra usage in **Billing & Plans**. Lifetime customers set up usage billing in **Billing & Plans** before adding recordings or starting transcription. [Usage ledger](../src/lib/billing-runtime/local-usage-ledger.ts)

Customers can review estimated charges, outstanding usage, and finalized payments in **Billing & Plans**. Callery records chargeable transcription after delivering the result. A recording that finishes after the billing cutoff can appear on a later statement under the terms it was accepted on. Historical billing remains available. Replayed provider events and resumed jobs use their original accounting records. [Scheduled billing work](cron-jobs.md)

Keep the app's private storage, processing, email, and authenticated cron configured before opening paid service. Verify hosted payments, signed delivery, and settlement in isolated Test Mode in addition to the disposable acceptance suite. [Managed hosting runbook](managed-hosting.md) · [Release checks](releases.md)
