type FocusTarget = Pick<HTMLElement, 'isConnected' | 'focus'>;
type InputEvent = Pick<Event, 'isTrusted'>;

export interface WorkspaceReturnFocusHost {
    requestFrame(callback: FrameRequestCallback): number;
    cancelFrame(id: number): void;
    animations(): Animation[];
    listenForInput(listener: (event: InputEvent) => void): () => void;
}

function browserHost(): WorkspaceReturnFocusHost {
    return {
        requestFrame: callback => window.requestAnimationFrame(callback),
        cancelFrame: id => window.cancelAnimationFrame(id),
        animations: () => document.getAnimations?.() || [],
        listenForInput(listener) {
            document.addEventListener('pointerdown', listener, true);
            document.addEventListener('keydown', listener, true);
            return () => {
                document.removeEventListener('pointerdown', listener, true);
                document.removeEventListener('keydown', listener, true);
            };
        },
    };
}

function runningFiniteAnimations(host: WorkspaceReturnFocusHost): Animation[] {
    return host.animations().filter(animation => {
        if (animation.playState !== 'running' || animation.playbackRate === 0) return false;
        const timing = animation.effect?.getComputedTiming();
        return timing !== undefined && Number.isFinite(timing.endTime) && timing.iterations !== Infinity;
    });
}

/** Restore once after teardown, then after finite transitions have flushed
 * React Aria's queued focus. Real user input always wins over either restore. */
export function scheduleWorkspaceReturnFocus(target: FocusTarget | null, onInitialReturn: () => void,
    host: WorkspaceReturnFocusHost = browserHost()): () => void {
    let disposed = false;
    let userInteracted = false;
    const frames = new Set<number>();
    const stopListening = host.listenForInput(event => { if (event.isTrusted) userInteracted = true; });
    const frame = (callback: () => void) => {
        if (disposed) return;
        const id = host.requestFrame(() => {
            frames.delete(id);
            if (!disposed) callback();
        });
        frames.add(id);
    };
    const focus = () => { if (!disposed && !userInteracted && target?.isConnected) target.focus({ preventScroll: true }); };
    const finishAfterTransitions = () => {
        if (disposed) return;
        if (userInteracted || !target?.isConnected) { stopListening(); return; }
        const pending = runningFiniteAnimations(host);
        if (pending.length) {
            // A canceled transition rejects finished; it is settled for our purpose.
            void Promise.allSettled(pending.map(animation => animation.finished)).then(() => frame(finishAfterTransitions));
            return;
        }
        // Run after transition-end handlers and their queued focus callbacks.
        frame(() => {
            if (runningFiniteAnimations(host).length) finishAfterTransitions();
            else { focus(); stopListening(); }
        });
    };
    frame(() => frame(() => {
        focus();
        // Scroll and history restoration still run when user input cancels focus.
        onInitialReturn();
        finishAfterTransitions();
    }));
    return () => {
        disposed = true;
        for (const id of frames) host.cancelFrame(id);
        frames.clear();
        stopListening();
    };
}
