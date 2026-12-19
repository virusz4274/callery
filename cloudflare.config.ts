import { bindings, defineConfig, defineWorker, exports as workerExports, triggers } from "cf/config";
import productionProfile from "./deployment/production.json" with { type: "json" };
import { getDodoAppOrigin, parseDodoMode } from "./src/lib/billing-runtime/dodo-deployment.mjs";
import { processingCeilings } from "./src/lib/processing-capacity.mjs";

// Opt in through the production scripts; shared local/self-host settings stay separate.
const production = process.env.CALLERY_DEPLOYMENT === "production";
const billingEnabled = process.env.NEXT_PUBLIC_ENABLE_BILLING === "true";
const capacity = processingCeilings(billingEnabled);
const recordingConsumers = capacity.active + Math.min(capacity.active, 8);
const dodoMode = parseDodoMode(process.env.DODO_PAYMENTS_MODE);
const background = process.env.CALLERY_WORKER_BACKGROUND === "true";
const googleClientId = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID?.trim();
const googleContacts = process.env.CALLERY_WORKER_GOOGLE_CONTACTS === "true";
const vapidPublicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY?.trim();
const sentryServer = process.env.CALLERY_WORKER_SENTRY === "true";
const workerName = production ? "callery" : "callery-preview";
const recordingQueue = `${workerName}-recordings`;
const maintenanceQueue = `${workerName}-maintenance`;
const exportWorkflow = `${workerName}-exports`;
const mediaBucket = process.env.CALLERY_WORKER_MEDIA_BUCKET;
const cpuMs = process.env.CALLERY_WORKER_CPU_MS === undefined ? undefined : Number(process.env.CALLERY_WORKER_CPU_MS);
const runtimeOrigin = production ? productionProfile.appOrigin : process.env.NEXT_PUBLIC_APP_URL;
const marketingOrigin = production ? productionProfile.websiteOrigin : process.env.NEXT_PUBLIC_MARKETING_URL || "";
if (background && (!mediaBucket || !runtimeOrigin || !runtimeOrigin.startsWith("https://"))) {
  throw new Error("Worker background processing requires CALLERY_WORKER_MEDIA_BUCKET and a public HTTPS app origin.");
}
if (dodoMode === null) {
  throw new Error("DODO_PAYMENTS_MODE must be off, test, or live.");
}
if (!production && dodoMode === "live") {
  throw new Error("Dodo Live Mode requires the production Worker profile.");
}
if (dodoMode !== "off") {
  if (!background || !billingEnabled) {
    throw new Error("Dodo Payments on Workers requires CALLERY_WORKER_BACKGROUND=true and NEXT_PUBLIC_ENABLE_BILLING=true.");
  }
  if (!getDodoAppOrigin(runtimeOrigin, dodoMode)) {
    throw new Error("Dodo Payments on Workers requires an eligible HTTPS NEXT_PUBLIC_APP_URL.");
  }
}
if (cpuMs !== undefined && (!Number.isInteger(cpuMs) || cpuMs < 10 || cpuMs > 300_000)) {
  throw new Error("CALLERY_WORKER_CPU_MS must be an integer from 10 to 300000.");
}
if (googleContacts && !googleClientId) {
  throw new Error("Worker Google Contacts requires NEXT_PUBLIC_GOOGLE_CLIENT_ID at build time.");
}

function optionalTextBindings(names: string[]) {
  return Object.fromEntries(names.flatMap(name => {
    const value = process.env[name]?.trim();
    return value ? [[name, bindings.text(value)]] : [];
  }));
}

// Cloudflare Workers deployment for the vinext build of this app.
// Secrets are NEVER committed here: set them with `cf workers secrets`
// (or the Cloudflare dashboard) — see docs/cloudflare-workers.md.
// Non-secret vars use bindings.text(); secret slots use bindings.secret()
// (value comes from the secret store at deploy time).
export default defineConfig({
  // Set via CLOUDFLARE_ACCOUNT_ID env var or uncomment:
  // accountId: "<your-account-id>",
  worker: defineWorker({
    name: workerName,
    ...(production ? { domains: [new URL(productionProfile.appOrigin).hostname], workersDev: false, previewUrls: false } : {}),
    entrypoint: "./worker/index.ts",
    compatibilityDate: "2026-10-04",
    compatibilityFlags: ["nodejs_compat"],
    assets: { notFoundHandling: "none" },
    ...(cpuMs === undefined ? {} : { limits: { cpuMs } }),
    ...(background ? {
      triggers: [
        triggers.queue({ name: recordingQueue, deadLetterQueue: `${recordingQueue}-dead`, maxBatchSize: 1, maxBatchTimeout: 1, maxConcurrency: recordingConsumers, maxRetries: 3 }),
        triggers.queue({ name: maintenanceQueue, deadLetterQueue: `${maintenanceQueue}-dead`, maxBatchSize: 1, maxBatchTimeout: 1, maxConcurrency: 2, maxRetries: 3 }),
        triggers.scheduled({ schedule: "* * * * *" }),
      ],
      exports: { ExportWorkflow: workerExports.workflow({ name: exportWorkflow, concurrency: { limit: 1 } }) },
    } : {}),
    env: {
      ASSETS: bindings.assets(),
      IMAGES: bindings.images(),
      CALLERY_MAX_ACTIVE_JOBS: bindings.text(String(capacity.active)),
      CALLERY_MAX_PROVIDER_JOBS: bindings.text(String(capacity.async)),
      // --- Non-secret configuration (safe to commit) ---
      EMAIL_PROVIDER: bindings.text("resend"),
      ...optionalTextBindings(["TRANSCRIPTION_PRICING_JSON"]),
      ...(vapidPublicKey ? {
        NEXT_PUBLIC_VAPID_PUBLIC_KEY: bindings.text(vapidPublicKey),
        VAPID_PRIVATE_KEY: bindings.secret(),
        VAPID_CONTACT_EMAIL: bindings.secret(),
      } : {}),
      ...(sentryServer ? { SENTRY_DSN: bindings.secret() } : {}),
      ...(googleClientId ? {
        NEXT_PUBLIC_GOOGLE_CLIENT_ID: bindings.text(googleClientId),
        GOOGLE_CLIENT_SECRET: bindings.secret(),
        ...optionalTextBindings(["NEXT_PUBLIC_GOOGLE_REDIRECT_URI"]),
        ...(googleContacts ? { GOOGLE_TOKEN_ENCRYPTION_KEY: bindings.secret() } : {}),
      } : {}),
      ...(production || background ? {
        NEXT_PUBLIC_APP_URL: bindings.text(runtimeOrigin!),
        NEXT_PUBLIC_MARKETING_URL: bindings.text(marketingOrigin),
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
          DODO_PAYMENTS_MODE: bindings.text(dodoMode),
          DODO_PAYMENTS_COLLECTION_ENABLED: bindings.text(String(dodoMode !== "off" && process.env.DODO_PAYMENTS_COLLECTION_ENABLED === "true")),
          DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED: bindings.text(String(dodoMode !== "off" && process.env.DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED === "true")),
          ...(dodoMode !== "off" ? {
            DODO_PAYMENTS_API_KEY: bindings.secret(),
            DODO_PAYMENTS_WEBHOOK_KEY: bindings.secret(),
            DODO_PAYMENTS_BUSINESS_ID: bindings.secret(),
            DODO_PAYMENTS_BRAND_ID: bindings.secret(),
          } : {}),
        } : {}),
        CRON_SECRET: bindings.secret(),
      } : {}),
      ...(background ? {
        RECORDING_QUEUE: bindings.queue({ name: recordingQueue }),
        MAINTENANCE_QUEUE: bindings.queue({ name: maintenanceQueue }),
        MEDIA_BUCKET: bindings.r2({ name: mediaBucket }),
        EXPORT_WORKFLOW: bindings.workflow({ name: exportWorkflow, worker: workerName, exportName: "ExportWorkflow" }),
        SONIOX_API_KEY: bindings.secret(),
        SONIOX_WEBHOOK_SECRET: bindings.secret(),
        GOOGLE_GENERATIVE_AI_API_KEY: bindings.secret(),
        ADMIN_EMAILS: bindings.secret(),
        TRANSCRIPTION_PROVIDER: bindings.text(process.env.TRANSCRIPTION_PROVIDER || "soniox"),
        ...optionalTextBindings(["GEMINI_MODEL_SUMMARY", "GEMINI_MODEL_TRANSLITERATION", "GEMINI_MODEL_EMBEDDING", "SEARCH_EMBEDDING_DIMENSIONS"]),
        ...(!billingEnabled ? optionalTextBindings(["SONIOX_MODEL_ID", "GEMINI_MODEL_TRANSCRIPTION"]) : {}),
        ...(!production && process.env.SONIOX_API_BASE_URL ? { SONIOX_API_BASE_URL: bindings.text(process.env.SONIOX_API_BASE_URL) } : {}),
        CALLERY_PAUSE_RECORDING_ADMISSION: bindings.text(String(process.env.CALLERY_PAUSE_RECORDING_ADMISSION === "true")),
        BILLING_STORAGE_LENGTH_VERIFIED: bindings.text(String(process.env.BILLING_STORAGE_LENGTH_VERIFIED === "true")),
        ...(billingEnabled || process.env.CALLERY_WORKER_ELEVENLABS === "true" || process.env.TRANSCRIPTION_PROVIDER === "elevenlabs" ? {
          ELEVENLABS_API_KEY: bindings.secret(), ELEVENLABS_WEBHOOK_SECRET: bindings.secret(),
          ...optionalTextBindings(["ELEVENLABS_WEBHOOK_ID"]),
          ...(!billingEnabled ? optionalTextBindings(["ELEVENLABS_MODEL_ID"]) : {}),
        } : {}),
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
