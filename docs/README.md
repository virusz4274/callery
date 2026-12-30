# Documentation Index

Use these guides to install, maintain, and develop Callery. The public website publishes selected guides under [Documentation](https://getcallery.com/docs).

## Start Here

- [Self-hosting Setup Guide](setup-guide.md) covers a fresh Node.js or Docker Compose install, database and object storage provisioning, and first-run checks.
- [Database initialization](setup-guide.md#initialize-the-database) explains how to check the deployment mode, seeded plans and signup settings.
- [Search setup](setup-guide.md#search-setup) covers built-in keyword search and optional MongoDB Vector Search.
- [User Guide](user-guide.md): end-user workflow across recordings, contacts, files, sharing, settings, support, and the web PWA
- [Small Team Setup and Recovery](small-team-setup.md): self-host company archives, invitations, access removal, and complete deployment backups
- [Transcription Batches](transcription-batches.md): bulk imports, saved batches, processing limits, and failure recovery
- [Admin Guide](admin-guide.md): admin routes, company access, health checks, incidents, plans, announcements, and operator runbook
- [Releases](releases.md) covers source releases, upgrades, and recorded verification results.

## Additional deployment references

- [Cloudflare Workers](cloudflare-workers.md) covers the experimental app runtime and its compatibility checks.
- [Website deployment](website-deployment.md) covers the separate Astro and Cloudflare Pages release.

## Developer Reference

- [Dependency Review](dependency-review.md): current toolchain, security fixes, compatibility decisions and upgrade checks
- [Architecture](architecture.md): system shape, async flows, security boundaries, and repository layout
- [API Reference](api-reference.md): Server Actions, route handlers, signed upload flow, webhooks, and cron endpoints
- [Integration API](integration-api.md): scoped tokens, recording uploads/downloads, transcription, and client examples
- [AI Assistant Connections](mcp-platforms.md): remote MCP, OAuth, client setup, platform acceptance, and public listing preparation
- [Recording Filenames](recording-filenames.md): supported recorder patterns and validated contact/date metadata
- [Data Model](data-model.md): MongoDB collections, important document fields, and index/TTL notes
- [Cron Jobs](cron-jobs.md): background job schedule, authorization, and operational notes
- [Android developer preview](android-app.md) covers the native recording library, contacts, automatic backup, transcription, account settings and [building from source](../mobile/README.md).

## Product Snapshot

- Next.js 16 App Router app with React 19 and Tailwind v4
- Upload sessions with signed completion tokens, using direct S3-compatible uploads or bounded app streaming according to deployment configuration
- Recording archive with transcripts, summaries, contact matching, and semantic search support
- Google Contacts sync plus contact-linked recording history
- Export jobs with downloadable archive parts and an offline viewer
- Better Auth authentication backed by MongoDB in every deployment
- Optional browser push, SMTP or Resend delivery, and transcription providers
- Native Android developer preview using Kotlin Multiplatform and the versioned recording API
- Admin health pings MongoDB and checks the S3 bucket with `HeadBucket`; AI and transcription checks inspect configuration without paid provider calls
