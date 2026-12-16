import {BROWSER_ROUTES, isEditorRoute} from '@/routing';

/** Maximum number of back/forward navigation entries retained in memory. */
export const MAX_NAVIGATION_HISTORY = 100;

/** Standard MouseEvent.button value for the browser/OS Back side button (X1). */
export const MOUSE_BUTTON_BACK = 3;

/** Standard MouseEvent.button value for the browser/OS Forward side button (X2). */
export const MOUSE_BUTTON_FORWARD = 4;

export type NavigationDirection = 'back' | 'forward';

export interface NavigationHistoryEntry {
    pathname: string;
    connectionId: string | null;
    tabId: string | null;
}

export interface NavigationHistoryState {
    entries: NavigationHistoryEntry[];
    index: number;
}

/**
 * Maps a DOM `MouseEvent.button` code to a navigation direction, or `null`
 * for standard mouse buttons (left, middle, right).
 */
export function navigationDirectionFromMouseButton(button: number): NavigationDirection | null {
    if (button === MOUSE_BUTTON_BACK) return 'back';
    if (button === MOUSE_BUTTON_FORWARD) return 'forward';
    return null;
}

/**
 * Normalizes any editor route (`/editor` or `/connections/:id/editor`) into a
 * canonical editor history entry with connection and tab identity, while
 * clearing editor-only fields on non-editor routes.
 */
export function normalizeNavigationEntry(
    pathname: string,
    connectionId: string | null,
    tabId: string | null,
): NavigationHistoryEntry {
    if (isEditorRoute(pathname)) {
        return {
            pathname: BROWSER_ROUTES.editor,
            connectionId,
            tabId,
        };
    }
    return {
        pathname,
        connectionId: null,
        tabId: null,
    };
}

export function areNavigationEntriesEqual(
    a: NavigationHistoryEntry,
    b: NavigationHistoryEntry,
): boolean {
    return a.pathname === b.pathname && a.connectionId === b.connectionId && a.tabId === b.tabId;
}

export function createNavigationHistory(): NavigationHistoryState {
    return {entries: [], index: -1};
}

function canRefineEditorEntryInPlace(
    current: NavigationHistoryEntry,
    next: NavigationHistoryEntry,
): boolean {
    if (current.pathname !== BROWSER_ROUTES.editor || next.pathname !== BROWSER_ROUTES.editor) {
        return false;
    }
    // Opening a connection's editor first visits `/editor` before its connection
    // or async tab list finishes loading; refine that placeholder instead of
    // leaving an unnavigable `tabId: null` stop in the back stack.
    if (current.connectionId === null && current.tabId === null && next.connectionId !== null) {
        return true;
    }
    return (
        current.connectionId === next.connectionId && current.tabId === null && next.tabId !== null
    );
}

/**
 * Appends a new navigation entry, deduplicating identical consecutive states,
 * refining unsettled editor placeholders in place, truncating any forward
 * entries on a branch, and capping total history length at `maxEntries`.
 */
export function recordNavigationEntry(
    state: NavigationHistoryState,
    entry: NavigationHistoryEntry,
    maxEntries = MAX_NAVIGATION_HISTORY,
): NavigationHistoryState {
    if (state.index >= 0 && state.index < state.entries.length) {
        const current = state.entries[state.index];
        if (areNavigationEntriesEqual(current, entry)) {
            return state;
        }
        if (canRefineEditorEntryInPlace(current, entry)) {
            const entries = state.entries.map((existing, idx) =>
                idx === state.index ? entry : existing,
            );
            return {entries, index: state.index};
        }
    }

    const base = state.index >= 0 ? state.entries.slice(0, state.index + 1) : [];
    const appended = [...base, entry];
    const trimmed =
        maxEntries > 0 && appended.length > maxEntries
            ? appended.slice(appended.length - maxEntries)
            : appended;

    return {
        entries: trimmed,
        index: trimmed.length - 1,
    };
}

/**
 * Steps backward or forward through `state`, skipping entries that match the
 * current location or fail `isValid` (e.g. closed tabs or disconnected
 * connections). Returns `null` when no valid target exists in that direction.
 */
export function stepNavigationHistory(
    state: NavigationHistoryState,
    direction: NavigationDirection,
    isValid: (entry: NavigationHistoryEntry) => boolean = () => true,
): {state: NavigationHistoryState; target: NavigationHistoryEntry} | null {
    if (state.entries.length === 0 || state.index < 0 || state.index >= state.entries.length) {
        return null;
    }

    const current = state.entries[state.index];
    const delta = direction === 'back' ? -1 : 1;

    for (
        let candidateIndex = state.index + delta;
        candidateIndex >= 0 && candidateIndex < state.entries.length;
        candidateIndex += delta
    ) {
        const candidate = state.entries[candidateIndex];
        if (areNavigationEntriesEqual(candidate, current)) continue;
        if (!isValid(candidate)) continue;
        return {
            state: {
                entries: state.entries,
                index: candidateIndex,
            },
            target: candidate,
        };
    }

    return null;
}
