import { bindings, defineConfig, defineWorker } from "cf/config";
import productionProfile from "./deployment/production.json" with { type: "json" };

// Opt in through the production scripts; shared local/self-host settings stay separate.
const production = process.env.CALLERY_DEPLOYMENT === "production";
const billingEnabled = process.env.NEXT_PUBLIC_ENABLE_BILLING !== "false";
const liveBilling = process.env.DODO_PAYMENTS_LIVE_ENABLED === "true";
const liveCollection = liveBilling && process.env.DODO_PAYMENTS_LIVE_COLLECTION_ENABLED === "true";
const manualTopups = liveCollection && process.env.DODO_PAYMENTS_LIVE_MANUAL_TOPUPS_ENABLED === "true";
const automaticTopups = liveCollection && process.env.DODO_PAYMENTS_LIVE_AUTOMATIC_TOPUPS_ENABLED === "true";

// Cloudflare Workers deployment for the vinext build of this app.
// Secrets are NEVER committed here: set them with `cf workers secrets`
// (or the Cloudflare dashboard) — see docs/cloudflare-workers.md.
// Non-secret vars use bindings.text(); secret slots use bindings.secret()
// (value comes from the secret store at deploy time).
export default defineConfig({
  // Set via CLOUDFLARE_ACCOUNT_ID env var or uncomment:
  // accountId: "<your-account-id>",
  worker: defineWorker({
    name: production ? "callery" : "callery-preview",
    ...(production ? { domains: [new URL(productionProfile.appOrigin).hostname], workersDev: false, previewUrls: false } : {}),
    entrypoint: "./worker/index.ts",
    compatibilityDate: "2026-10-04",
    compatibilityFlags: ["nodejs_compat"],
    assets: { notFoundHandling: "none" },
    env: {
      ASSETS: bindings.assets(),
      IMAGES: bindings.images(),
      // --- Non-secret configuration (safe to commit) ---
      EMAIL_PROVIDER: bindings.text("resend"),
      ...(production ? {
        NEXT_PUBLIC_APP_URL: bindings.text(productionProfile.appOrigin),
        NEXT_PUBLIC_MARKETING_URL: bindings.text(productionProfile.websiteOrigin),
        NEXT_PUBLIC_ENABLE_BILLING: bindings.text(String(billingEnabled)),
        // Values come exclusively from the deployment's Cloudflare secret store.
        MONGODB_URI: bindings.secret(),
        BETTER_AUTH_SECRET: bindings.secret(),
        R2_ACCESS_KEY_ID: bindings.secret(),
        R2_SECRET_ACCESS_KEY: bindings.secret(),
        R2_ENDPOINT: bindings.secret(),
        R2_BUCKET_NAME: bindings.secret(),
        RESEND_API_KEY: bindings.secret(),
        EMAIL_FROM: bindings.secret(),
        ...(billingEnabled ? {
          DODO_PAYMENTS_LIVE_ENABLED: bindings.text(String(liveBilling)),
          DODO_PAYMENTS_LIVE_COLLECTION_ENABLED: bindings.text(String(liveCollection)),
          ...(liveBilling ? {
            DODO_PAYMENTS_API_KEY: bindings.secret(),
            DODO_PAYMENTS_WEBHOOK_KEY: bindings.secret(),
            DODO_PAYMENTS_BUSINESS_ID: bindings.secret(),
            DODO_PAYMENTS_BRAND_ID: bindings.secret(),
          } : {}),
          ...(liveCollection ? {
            DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON: bindings.secret(),
            DODO_PAYMENTS_LIVE_MANUAL_TOPUPS_ENABLED: bindings.text(String(manualTopups)),
            DODO_PAYMENTS_LIVE_AUTOMATIC_TOPUPS_ENABLED: bindings.text(String(automaticTopups)),
            DODO_PAYMENTS_LIVE_PORTAL_REVIEWED: bindings.text(String(process.env.DODO_PAYMENTS_LIVE_PORTAL_REVIEWED === "true")),
            DODO_PAYMENTS_LIVE_PLAN_CHANGES_ENABLED: bindings.text(String(process.env.DODO_PAYMENTS_LIVE_PLAN_CHANGES_ENABLED === "true")),
            ...(manualTopups ? { DODO_PAYMENTS_LIVE_WALLET_PRODUCT_ID: bindings.secret() } : {}),
            ...(automaticTopups ? { DODO_PAYMENTS_LIVE_MANDATE_PRODUCT_ID: bindings.secret() } : {}),
          } : {}),
        } : {}),
        CRON_SECRET: bindings.secret(),
      } : {}),
      // --- Secrets (set via `cf workers secrets`, never commit values) ---
      // MONGODB_URI: bindings.secret(),
      // BETTER_AUTH_SECRET: bindings.secret(),
      // RESEND_API_KEY: bindings.secret(),
      // NEXT_PUBLIC_APP_URL is inlined into the client bundle at build time
      // from the build environment (see docs/cloudflare-workers.md).
    },
  }),
});
