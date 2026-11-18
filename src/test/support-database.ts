import { ObjectId, type Db, type Document } from 'mongodb';
import type { SupportMessageDocument } from '@/lib/db/support-messages';

function clone<T>(value: T): T {
    if (value instanceof ObjectId) return new ObjectId(value.toString()) as T;
    if (value instanceof Date) return new Date(value) as T;
    if (Array.isArray(value)) return value.map(clone) as T;
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)])) as T;
    return value;
}
function field(row: Document, path: string): unknown {
    return path.split('.').reduce<unknown>((value, key) => value && typeof value === 'object' ? (value as Document)[key] : undefined, row);
}
function equal(a: unknown, b: unknown): boolean {
    if (a instanceof ObjectId && b instanceof ObjectId) return a.equals(b);
    return a instanceof Date && b instanceof Date ? +a === +b : a === b;
}
function matches(row: Document, filter: Document): boolean {
    return Object.entries(filter).every(([path, expected]) => {
        if (path === '$or') return (expected as Document[]).some(value => matches(row, value));
        const actual = field(row, path);
        if (expected && typeof expected === 'object' && !(expected instanceof Date) && !(expected instanceof ObjectId)) {
            return Object.entries(expected).every(([operator, operand]) => {
                if (operator === '$exists') return (actual !== undefined) === operand;
                if (operator === '$ne') return !equal(actual, operand);
                if (operator === '$in') return (operand as unknown[]).some(value => equal(actual, value));
                if (operator === '$lte') return actual !== undefined && (actual as number) <= (operand as number);
                if (operator === '$gt') return actual !== undefined && (actual as number) > (operand as number);
                throw new Error(`Unsupported support fixture operator ${operator}`);
            });
        }
        return equal(actual, expected);
    });
}
function set(row: Document, path: string, value: unknown, remove = false) {
    const parts = path.split('.');
    let parent = row;
    for (const part of parts.slice(0, -1)) parent = parent[part] ||= {};
    if (remove) delete parent[parts.at(-1)!]; else parent[parts.at(-1)!] = clone(value);
}
function apply(row: Document, update: Document) {
    for (const [key, value] of Object.entries(update.$set || {})) set(row, key, value);
    for (const key of Object.keys(update.$unset || {})) set(row, key, undefined, true);
    for (const [key, value] of Object.entries(update.$inc || {})) set(row, key, Number(field(row, key) || 0) + Number(value));
    for (const [key, value] of Object.entries(update.$push || {})) {
        const operation = value as { $each: unknown[]; $slice: number };
        set(row, key, [...(field(row, key) as unknown[] || []), ...operation.$each].slice(operation.$slice));
    }
}

/** Mongo subset for support CAS/lease tests; never opens a database connection. */
export class SupportDatabase {
    rows: SupportMessageDocument[] = [];
    reads = 0;
    beforeUpdate?: (filter: Document, update: Document) => void;
    asDb(): Db {
        const state = this;
        return { collection(name: string) {
            if (name !== 'support_messages') throw new Error('Unexpected support fixture collection');
            return {
                async insertOne(row: SupportMessageDocument) { state.rows.push(clone(row)); return { insertedId: row._id }; },
                async findOne(filter: Document) { state.reads++; return clone(state.rows.find(row => matches(row, filter)) || null); },
                async findOneAndUpdate(filter: Document, update: Document, options: { returnDocument?: string } = {}) {
                    const row = state.rows.find(value => matches(value, filter));
                    if (!row) return null;
                    const before = clone(row); apply(row, update); return options.returnDocument === 'before' ? before : clone(row);
                },
                async updateOne(filter: Document, update: Document) {
                    state.beforeUpdate?.(filter, update);
                    const row = state.rows.find(value => matches(value, filter));
                    if (!row) return { matchedCount: 0, modifiedCount: 0 };
                    apply(row, update); return { matchedCount: 1, modifiedCount: 1 };
                },
                async countDocuments(filter: Document) { return state.rows.filter(row => matches(row, filter)).length; },
                find(filter: Document, options?: { projection?: Document }) {
                    let values = state.rows.filter(row => matches(row, filter)).map(clone);
                    const cursor = { sort() { values.sort((a, b) => +b.createdAt - +a.createdAt); return cursor; },
                        skip(count: number) { values = values.slice(count); return cursor; }, limit(count: number) { values = values.slice(0, count); return cursor; },
                        async toArray() { for (const row of values) for (const path of Object.keys(options?.projection || {})) set(row, path, undefined, true); return values; } };
                    return cursor;
                },
            };
        } } as unknown as Db;
    }
}
