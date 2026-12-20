'use client';

import { useMemo, useSyncExternalStore } from 'react';
import { z } from 'zod';
import type { SavedRecordingsView } from '@/components/recordings/toolbar/types';
import { OrganizationFilterSchema } from '@/lib/recording-metadata';

const limit = 10;
const empty: SavedRecordingsView[] = [];
const viewSchema = OrganizationFilterSchema.extend({
    id: z.string().min(1), name: z.string(), search: z.string().optional(),
    sortBy: z.enum(['date', 'duration']), sortOrder: z.enum(['asc', 'desc']),
    startDate: z.string().optional(), endDate: z.string().optional(),
    contactId: z.string().optional(), needsTranscription: z.boolean().optional(),
});
const entrySchema = z.object({ order: z.number().int().positive(), view: viewSchema });

function parse(raw: string | null): unknown {
    try { return raw ? JSON.parse(raw) : null; }
    catch { return null; }
}

// A view is created once and deleted by ID. Independent edits never replace a
// shared list, even in browsers without Web Locks or with delayed storage events.
export function savedViewStore(owner: string | undefined, tab: Window | undefined) {
    const legacyKey = `callery:recordings:saved-views:${owner}`;
    const prefix = `callery:recordings:view:${encodeURIComponent(owner ?? '')}:`;
    const key = (id: string) => prefix + encodeURIComponent(id);
    let snapshot = empty;
    let memoryOnly = !tab || !owner;
    const listeners = new Set<() => void>();

    const read = (storage: Storage) => {
        const names = new Set<string>();
        for (let i = 0; i < storage.length; i++) {
            const name = storage.key(i);
            if (name?.startsWith(prefix)) names.add(name);
        }
        const entries: z.infer<typeof entrySchema>[] = [];
        for (const name of names) {
            const entry = entrySchema.safeParse(parse(storage.getItem(name)));
            if (entry.success && key(entry.data.view.id) === name) entries.push(entry.data);
        }
        entries.sort((a, b) => b.order - a.order || (a.view.id < b.view.id ? -1 : a.view.id > b.view.id ? 1 : 0));
        const views = entries.map(entry => entry.view);
        // Keep previously saved filters readable. A marker hides just one old
        // ID without writing another tab's older copy of the array.
        const legacy = parse(storage.getItem(legacyKey));
        const oldIds = new Set<string>();
        if (Array.isArray(legacy)) for (const item of legacy) {
            const view = viewSchema.safeParse(item);
            if (!view.success || oldIds.has(view.data.id)) continue;
            oldIds.add(view.data.id);
            if (storage.getItem(key(view.data.id)) === null) views.push(view.data);
        }
        const remove = (id: string) => {
            if (!oldIds.has(id)) return storage.removeItem(key(id));
            storage.setItem(key(id), 'null');
            // When no original views remain, discard the old array and its markers.
            if ([...oldIds].every(oldId => storage.getItem(key(oldId)) === 'null')) {
                storage.removeItem(legacyKey);
                for (const oldId of oldIds) storage.removeItem(key(oldId));
            }
        };
        return { views, remove, nextOrder: (entries[0]?.order ?? 0) + 1 };
    };

    const refresh = (edit?: { add: SavedRecordingsView } | { remove: string }) => {
        if (!memoryOnly && tab) {
            try {
                const storage = tab.localStorage;
                if (edit) {
                    const current = read(storage);
                    if ('add' in edit) storage.setItem(key(edit.add.id), JSON.stringify({ order: current.nextOrder, view: edit.add }));
                    else current.remove(edit.remove);
                }
                const { views, remove } = read(storage);
                snapshot = views.slice(0, limit);
                for (const extra of views.slice(limit)) remove(extra.id);
            } catch { memoryOnly = true; }
        }
        if (memoryOnly && edit) {
            const id = 'add' in edit ? edit.add.id : edit.remove;
            const remaining = snapshot.filter(view => view.id !== id);
            snapshot = 'add' in edit ? [edit.add, ...remaining].slice(0, limit) : remaining;
        }
        listeners.forEach(notify => notify());
    };
    const onStorage = ({ key: changed }: StorageEvent) => {
        if (changed === null || changed === legacyKey || changed.startsWith(prefix)) refresh();
    };
    return {
        getSnapshot: () => snapshot,
        subscribe(notify: () => void) {
            listeners.add(notify);
            tab?.addEventListener('storage', onStorage);
            refresh();
            return () => {
                listeners.delete(notify);
                if (!listeners.size) tab?.removeEventListener('storage', onStorage);
            };
        },
        add: (view: SavedRecordingsView) => refresh({ add: view }),
        remove: (id: string) => refresh({ remove: id }),
    };
}

export function useSavedViews(owner?: string) {
    const store = useMemo(() => savedViewStore(owner, typeof window === 'undefined' ? undefined : window), [owner]);
    const savedViews = useSyncExternalStore(store.subscribe, store.getSnapshot, () => empty);
    return { savedViews, addView: store.add, removeView: store.remove };
}
