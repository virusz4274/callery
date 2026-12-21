import type { CollectionOptions, CreateIndexesOptions, CreateIndexOptions, Db, Document, IndexOptions, IndexSpecification } from 'mongodb';

// A Worker isolate serves one configured MongoDB database. Better Auth creates
// a new adapter per event and otherwise rebuilds its indexes on every request.
// Retain only successful definitions, never a pending promise, Db or socket.
const completedIndexes = new Map<string, string>();

export function workerAuthDatabase(db: Db): Db {
    const adapterDb: Db = Object.create(db);
    adapterDb.collection = <T extends Document>(name: string, options?: CollectionOptions) => {
        // Db.collection returns a fresh handle, scoped to this adapter call.
        const collection = db.collection<T>(name, options);
        const createIndex = collection.createIndex.bind(collection);
        collection.createIndex = async (...args: [IndexSpecification, CreateIndexesOptions?]
            | [IndexSpecification, IndexOptions | undefined, CreateIndexOptions | undefined]) => {
            if (args.length === 3) return createIndex(...args);
            const [keys, settings] = args;
            const definition = JSON.stringify([db.databaseName, name, keys, settings]);
            const completed = completedIndexes.get(definition);
            if (completed) return completed;
            const index = await createIndex(keys, settings);
            completedIndexes.set(definition, index);
            return index;
        };
        return collection;
    };
    return adapterDb;
}
