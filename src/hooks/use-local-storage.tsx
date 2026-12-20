
'use client';

import { useMemo, useSyncExternalStore } from 'react';

type Change<T> = T | ((current: T) => T);

/** Never write a render snapshot back on mount or after receiving another tab's changes. */
export function localValueStore<T>(key: string, initial: T, tab: Window | undefined) {
    let snapshot = initial;
    let inMemory = false;
    const listeners = new Set<() => void>();
    const read = (): T => {
        if (!tab || inMemory) return snapshot;
        try {
            const raw = tab.localStorage.getItem(key);
            return raw === null ? initial : JSON.parse(raw);
        } catch { return snapshot; }
    };
    const publish = (next: T) => {
        snapshot = next;
        listeners.forEach(notify => notify());
    };
    const subscribe = (notify: () => void) => {
        const refresh = (event: StorageEvent) => {
            if (event.key === key || event.key === null) publish(read());
        };
        listeners.add(notify);
        tab?.addEventListener('storage', refresh);
        snapshot = read();
        return () => {
            listeners.delete(notify);
            tab?.removeEventListener('storage', refresh);
        };
    };
    const set = (change: Change<T>) => {
        const write = () => {
            const value = change instanceof Function ? change(read()) : change;
            try { tab?.localStorage.setItem(key, JSON.stringify(value)); }
            catch { inMemory = true; }
            publish(value);
        };
        // Serialize simultaneous read-modify-write operations where Web Locks are available.
        if (change instanceof Function && tab?.navigator.locks) {
            void tab.navigator.locks.request(key, write).catch(() => write());
        } else write();
    };
    return { getSnapshot: () => snapshot, subscribe, set };
}

export function useLocalStorage<T>(key: string, initialValue: T): [T, (value: Change<T>) => void] {
    const store = useMemo(() => localValueStore(key, initialValue, typeof window === 'undefined' ? undefined : window), [key, initialValue]);
    const value = useSyncExternalStore(store.subscribe, store.getSnapshot, () => initialValue);
    return [value, store.set];
}
