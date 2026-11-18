import { config } from 'dotenv';

const usage = `pnpm recording:backfill-metadata [--apply] [--batch-size=100] [--limit=1000] [--after=RECORDING_ID]
Default: read-only dry run. --apply copies current archive/star/tag metadata to existing passage rows for the live owner and generation only.
No recordings, original tags, transcripts, embeddings, provider receipts or publication state are changed. No AI/provider requests are made.
The selected deployment configuration is read without overriding environment values. Output contains aggregate counts only.
Use --limit for a bounded rehearsal and --after to resume after a known recording ObjectId. Repeated runs are safe.`;

const args = process.argv.slice(2);
if (args.includes('--help')) {
    console.log(usage);
} else {
    const options: { apply: boolean; batchSize?: number; limit?: number; after?: string } = { apply: false };
    for (const argument of args) {
        if (argument === '--apply') options.apply = true;
        else if (/^--batch-size=\d+$/.test(argument)) options.batchSize = Number(argument.slice('--batch-size='.length));
        else if (/^--limit=\d+$/.test(argument)) options.limit = Number(argument.slice('--limit='.length));
        else if (/^--after=[a-f\d]{24}$/i.test(argument)) options.after = argument.slice('--after='.length);
        else throw new Error('Unknown or invalid argument. Use --help.');
    }
    if (options.batchSize !== undefined && (options.batchSize < 1 || options.batchSize > 1000)) throw new Error('batch-size must be 1–1000.');
    if (options.limit !== undefined && (options.limit < 1 || options.limit > 1_000_000)) throw new Error('limit must be 1–1000000.');
    config({ quiet: true, override: false });
    let client: { close(): Promise<void> } | undefined;
    try {
        const { MongoClient } = await import('mongodb');
        const { mongoUri } = await import('../src/lib/config');
        const { backfillRecordingOrganization } = await import('../src/lib/search/organization-backfill');
        // A dedicated connection keeps this command independent of app caches
        // and raw connection-error logging. Never print a URI or driver error.
        const connection = new MongoClient(mongoUri(), { appName: 'callery-organization-backfill', maxPoolSize: 2,
            serverSelectionTimeoutMS: 5000, connectTimeoutMS: 10_000, socketTimeoutMS: 45_000 });
        client = connection;
        await connection.connect();
        const result = await backfillRecordingOrganization(connection.db(), options);
        console.log(JSON.stringify(result));
        if (result.failed) process.exitCode = 1;
    } catch {
        console.error('Recording organization backfill could not complete. Check deployment connectivity and rerun the dry run. No provider requests were made.');
        process.exitCode = 1;
    } finally {
        try { await client?.close(); }
        catch { console.error('Backfill connection cleanup failed.'); process.exitCode = 1; }
    }
}
