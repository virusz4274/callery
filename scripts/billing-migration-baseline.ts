import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { config } from 'dotenv';
import { MongoClient } from 'mongodb';
import { readStripeMigrationBaseline } from '../src/lib/billing-runtime/stripe-migration-reader';
import { MIGRATION_APPLY_DISABLED, prepareStripeMigration, type MigrationPreparation } from '../src/lib/billing-runtime/migration-staging';
import { previewStripeActiveCutover, previewStripeSourceClearance, type StripeSourceClearanceInput } from '../src/lib/billing-runtime/stripe-source-clearance';
import { createStripeClient } from '../src/lib/stripe';
import { armStripeWalletRetirement, authorizeStripeMigration, MigrationAuthorizationError, type StripeMigrationAuthorizationInput } from '../src/lib/billing-runtime/migration-handoff';
import { applyStripeLifetimeMigration, type StripeLifetimeHandoffInput } from '../src/lib/billing-runtime/lifetime-migration';
import { stageActiveStripeCutover } from '../src/lib/billing-runtime/active-cutover-staging';

class ArgumentError extends Error {}

async function argumentsFrom(argv: string[]): Promise<{ subjects: string[];
    prepare?: Omit<MigrationPreparation, 'subject'>; verify?: Omit<StripeSourceClearanceInput, 'subject'>;
    activeCutover?: Omit<StripeSourceClearanceInput, 'subject'>;
    stageActive?: Omit<StripeSourceClearanceInput, 'subject'>;
    arm?: Omit<StripeSourceClearanceInput, 'subject'>;
    lifetime?: Omit<StripeLifetimeHandoffInput, 'subject'>;
    authorize?: Omit<StripeMigrationAuthorizationInput, 'subject'> }> {
    const [mode, value] = argv;
    if (mode === '--apply') throw new ArgumentError(MIGRATION_APPLY_DISABLED);
    if (mode === '--apply-lifetime' && argv.length === 15 && argv[1] === '--subject' && argv[3] === '--review' && argv[5] === '--merchant'
        && argv[7] === '--destination-merchant' && argv[9] === '--destination-customer' && argv[11] === '--catalog-version' && argv[13] === '--mode') {
        const environment = argv[14];
        if ((environment !== 'test' && environment !== 'live') || !/^[a-f0-9]{64}$/.test(argv[4]) || !/^acct_[A-Za-z0-9]+$/.test(argv[6])
            || !/^[\w-]{1,200}$/.test(argv[8]) || !/^cus_[\w-]{1,196}$/.test(argv[10]) || !/^[a-f0-9]{64}$/.test(argv[12])) {
            throw new ArgumentError('Select the current Lifetime review, exact Stripe and Dodo accounts, existing Dodo customer and published Lifetime offer.');
        }
        return { subjects: [argv[2].trim()], lifetime: { reviewId: argv[4], merchantAccount: argv[6], environment,
            destinationMerchantAccount: argv[8], destinationCustomerId: argv[10], catalogVersion: argv[12] } };
    }
    if (mode === '--authorize' && argv.length === 15 && argv[1] === '--subject' && argv[3] === '--review' && argv[5] === '--merchant'
        && argv[7] === '--destination-merchant' && argv[9] === '--plan' && argv[11] === '--catalog-version' && argv[13] === '--mode') {
        const environment = argv[14];
        if ((environment !== 'test' && environment !== 'live') || !/^[a-f0-9]{64}$/.test(argv[4]) || !/^acct_[A-Za-z0-9]+$/.test(argv[6])
            || !/^[A-Za-z0-9_.:-]{1,200}$/.test(argv[8]) || !argv[10] || !argv[12]) {
            throw new ArgumentError('Use an explicit mode, the current reviewed migration hash, both merchant accounts and the published destination offer.');
        }
        return { subjects: [argv[2].trim()], authorize: { reviewId: argv[4], merchantAccount: argv[6], environment,
            destinationMerchantAccount: argv[8], planKey: argv[10], catalogVersion: argv[12] } };
    }
    if (['--verify-source', '--check-active-cutover', '--stage-active-cutover', '--arm-wallet-retirement'].includes(mode) && argv.length === 9 && argv[1] === '--subject' && argv[3] === '--review'
        && argv[5] === '--merchant' && argv[7] === '--mode') {
        const environment = argv[8];
        if ((environment !== 'test' && environment !== 'live') || !/^[a-f0-9]{64}$/.test(argv[4]) || !/^acct_[A-Za-z0-9]+$/.test(argv[6])) {
            throw new ArgumentError('Use the reviewed migration hash and an explicit Stripe merchant account and mode.');
        }
        const source: Omit<StripeSourceClearanceInput, 'subject'> = { reviewId: argv[4], merchantAccount: argv[6], environment };
        if (mode === '--check-active-cutover') return { subjects: [argv[2].trim()], activeCutover: source };
        if (mode === '--stage-active-cutover') return { subjects: [argv[2].trim()], stageActive: source };
        return { subjects: [argv[2].trim()], ...(mode === '--verify-source' ? { verify: source } : { arm: source }) };
    }
    if (mode === '--prepare' && argv.length === 7 && argv[1] === '--subject' && argv[3] === '--checkpoint' && argv[5] === '--cutover-at') {
        const time = new Date(argv[6]);
        if (!/^[a-f0-9]{64}$/.test(argv[4]) || !Number.isFinite(time.valueOf()) || time.toISOString() !== argv[6]) {
            throw new ArgumentError('Use the reviewed checkpoint hash and a UTC timestamp such as 2027-03-01T00:00:00.000Z.');
        }
        return { subjects: [argv[2].trim()], prepare: { expectedCheckpointId: argv[4], proposedCutoverAt: time } };
    }
    if (argv.length !== 2 || !['--subject', '--cohort-file'].includes(mode)) throw new ArgumentError('Select an explicit account or cohort. Use --help.');
    return { subjects: mode === '--subject' ? [value.trim()] : (await readFile(value, 'utf8')).split(/\r?\n/).map(subject => subject.trim()).filter(Boolean) };
}

async function main() {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === '--help') {
        console.log('pnpm exec tsx scripts/billing-migration-baseline.ts (--subject ID | --cohort-file FILE)');
        console.log('pnpm exec tsx scripts/billing-migration-baseline.ts --prepare --subject ID --checkpoint HASH --cutover-at UTC_TIMESTAMP');
        console.log('Default output is read only and uses hashed identifiers. The cohort file contains one stable auth subject per line, up to 100.');
        console.log('pnpm exec tsx scripts/billing-migration-baseline.ts --verify-source --subject ID --review HASH --merchant ACCOUNT --mode test|live');
        console.log('pnpm exec tsx scripts/billing-migration-baseline.ts --check-active-cutover --subject ID --review HASH --merchant ACCOUNT --mode test|live');
        console.log('pnpm exec tsx scripts/billing-migration-baseline.ts --stage-active-cutover --subject ID --review HASH --merchant ACCOUNT --mode test|live');
        console.log('pnpm exec tsx scripts/billing-migration-baseline.ts --arm-wallet-retirement --subject ID --review HASH --merchant ACCOUNT --mode test|live');
        console.log('pnpm exec tsx scripts/billing-migration-baseline.ts --apply-lifetime --subject ID --review HASH --merchant STRIPE_ACCOUNT --destination-merchant DODO_BUSINESS --destination-customer DODO_CUSTOMER --catalog-version VERSION --mode test|live');
        console.log('pnpm exec tsx scripts/billing-migration-baseline.ts --authorize --subject ID --review HASH --merchant STRIPE_ACCOUNT --destination-merchant DODO_BUSINESS --plan PLAN --catalog-version VERSION --mode test|live');
        console.log('Source verification uses STRIPE_MIGRATION_READ_KEY. Authorization enables the selected checkout. Live authorization requires an accepted Dodo collection runtime. Paid activation still requires confirmed Dodo settlement.');
        return;
    }
    const { subjects, prepare, verify, activeCutover, stageActive, arm, authorize, lifetime } = await argumentsFrom(args);
    const unique = new Set(subjects);
    if (!subjects.length || unique.size !== subjects.length || subjects.length > 100 || subjects.some(subject => !subject || subject.length > 256 || /[\s@]/.test(subject))) {
        throw new ArgumentError('Select 1–100 unique stable auth subjects.');
    }
    config({ quiet: true });
    const stripeKey = process.env.STRIPE_MIGRATION_READ_KEY;
    const source = authorize || verify || activeCutover || stageActive || arm || lifetime;
    if (source && !stripeKey?.startsWith(`rk_${source.environment}_`)) {
        throw new ArgumentError('Set STRIPE_MIGRATION_READ_KEY to a restricted Stripe read key for the selected mode.');
    }
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new Error('MONGODB_URI is required.');
    const client = new MongoClient(uri, { readPreference: 'primary', appName: 'Callery billing migration baseline' });
    try {
        const db = (await client.connect()).db();
        for (const subject of unique) {
            if (stageActive) {
                const staged = await stageActiveStripeCutover(db, createStripeClient(stripeKey!), { subject, ...stageActive });
                console.log(JSON.stringify({ state: 'active_cutover_staged', id: staged.id, reviewId: staged.reviewId,
                    sourceCheckpointId: staged.sourceCheckpointId, paidThrough: staged.paidThrough }));
                continue;
            }
            if (lifetime) {
                const server = registerHooks({
                    resolve(specifier, context, nextResolve) {
                        return nextResolve(specifier, specifier === 'server-only'
                            ? { ...context, conditions: [...context.conditions, 'react-server'] } : context);
                    },
                });
                try {
                    const { loadConfiguredDodoRuntime } = await import('../src/lib/billing-runtime/dodo-config');
                    const runtime = await loadConfiguredDodoRuntime(db);
                    if (!runtime) throw new MigrationAuthorizationError('Configure the reviewed Dodo connection before the Lifetime handoff.');
                    const applied = await applyStripeLifetimeMigration(db, createStripeClient(stripeKey!), runtime, { subject, ...lifetime });
                    console.log(JSON.stringify({ state: applied.state, sourceKind: applied.sourceKind, reviewId: applied.reviewId,
                        sourceCheckpointId: applied.sourceCheckpointId, destinationContractId: applied.destinationContractId }));
                } finally { server.deregister(); }
                continue;
            }
            if (arm) {
                const approval = await armStripeWalletRetirement(db, createStripeClient(stripeKey!), { subject, ...arm });
                console.log(JSON.stringify({ state: 'wallet_retirement_armed', reviewId: approval.reviewId, sourceCheckpointId: approval.sourceCheckpointId,
                    proposedCutoverAt: approval.proposedCutoverAt, armedAt: approval.armedAt, openingMicros: approval.openingMicros, grants: approval.grants }));
                continue;
            }
            if (authorize) {
                // The CLI is a server process. Resolve the server marker for the
                // lazily loaded, gated production Dodo runtime without changing other package conditions.
                const server = authorize.environment === 'live' ? registerHooks({
                    resolve(specifier, context, nextResolve) {
                        return nextResolve(specifier, specifier === 'server-only'
                            ? { ...context, conditions: [...context.conditions, 'react-server'] } : context);
                    },
                }) : undefined;
                let approved;
                try { approved = await authorizeStripeMigration(db, createStripeClient(stripeKey!), { subject, ...authorize }); }
                finally { server?.deregister(); }
                console.log(JSON.stringify({ state: approved.state, authorizationId: approved.authorizationId, reviewId: approved.reviewId,
                    sourceCheckpointId: approved.sourceCheckpointId, checkoutUntil: approved.checkoutUntil }));
                continue;
            }
            const output = verify ? await previewStripeSourceClearance(db, createStripeClient(stripeKey!), { subject, ...verify })
                : activeCutover ? await previewStripeActiveCutover(db, createStripeClient(stripeKey!), { subject, ...activeCutover })
                : prepare ? await prepareStripeMigration(db, { subject, ...prepare }) : await readStripeMigrationBaseline(db, subject);
            console.log(JSON.stringify(output));
        }
    } finally { await client.close(); }
}

main().catch(error => {
    console.error(error instanceof ArgumentError || error instanceof MigrationAuthorizationError ? error.message : 'Could not generate or stage the billing migration review. Check the reviewed hash, arguments and database access.');
    process.exitCode = 1;
});
