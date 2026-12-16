import {useContext, useEffect, useRef} from 'react';
import {useLocation, useNavigate} from 'react-router-dom';
import {DatabaseContext} from '@/contexts/DatabaseContext';
import {EditorContext} from '@/contexts/EditorContext';
import {BROWSER_ROUTES, buildEditorRoute, isEditorRoute} from '@/routing';
import {
    areNavigationEntriesEqual,
    createNavigationHistory,
    navigationDirectionFromMouseButton,
    normalizeNavigationEntry,
    recordNavigationEntry,
    stepNavigationHistory,
    type NavigationHistoryEntry,
    type NavigationHistoryState,
} from '@/utils/navigationHistory';
import {hasOpenModal} from './useEscapeKey';

interface PendingNavigation {
    target: NavigationHistoryEntry;
    startEntry: NavigationHistoryEntry;
}

function isTransientPendingEntry(
    entry: NavigationHistoryEntry,
    pending: PendingNavigation,
): boolean {
    if (areNavigationEntriesEqual(entry, pending.startEntry)) {
        return true;
    }
    return (
        pending.target.pathname === BROWSER_ROUTES.editor &&
        entry.pathname === BROWSER_ROUTES.editor &&
        (entry.connectionId === null ||
            (entry.connectionId === pending.target.connectionId && entry.tabId === null) ||
            (entry.connectionId === pending.startEntry.connectionId &&
                entry.tabId === pending.startEntry.tabId))
    );
}

function isBlockingModalOpen(): boolean {
    if (hasOpenModal()) return true;
    return (
        typeof document !== 'undefined' &&
        document.querySelector('[role="dialog"], [aria-modal="true"]') !== null
    );
}

/**
 * Enables browser-style Back and Forward navigation via mouse side buttons
 * (`button === 3` and `button === 4`) across app routes, open connections, and
 * editor tabs, while preventing native browser/WebView history hijacking.
 */
export function useMouseNavigation(): void {
    const database = useContext(DatabaseContext);
    const editor = useContext(EditorContext);
    const location = useLocation();
    const navigate = useNavigate();

    const activeConnectionId = database?.activeConnectionId ?? null;
    const activeTabId = editor?.activeTab?.id ?? null;
    const isTabPreviewing = editor?.isTabPreviewing;
    const isCurrentTabPreviewing =
        activeConnectionId !== null &&
        activeTabId !== null &&
        Boolean(isTabPreviewing?.(activeConnectionId, activeTabId));

    const historyRef = useRef<NavigationHistoryState>(createNavigationHistory());
    const pendingNavigationRef = useRef<PendingNavigation | null>(null);
    const latestStateRef = useRef({
        pathname: location.pathname,
        database,
        editor,
        navigate,
    });

    useEffect(() => {
        latestStateRef.current = {
            pathname: location.pathname,
            database,
            editor,
            navigate,
        };
    }, [location.pathname, database, editor, navigate]);

    useEffect(() => {
        if (isCurrentTabPreviewing) return;

        const entry = normalizeNavigationEntry(location.pathname, activeConnectionId, activeTabId);
        const pending = pendingNavigationRef.current;

        if (pending) {
            if (areNavigationEntriesEqual(entry, pending.target)) {
                pendingNavigationRef.current = null;
                return;
            }
            // Wait while React/Router flushes multi-part state updates (route +
            // connection switch + active tab) toward the stepped target.
            if (isTransientPendingEntry(entry, pending)) {
                return;
            }
            pendingNavigationRef.current = null;
        }

        historyRef.current = recordNavigationEntry(historyRef.current, entry);
    }, [location.pathname, activeConnectionId, activeTabId, isCurrentTabPreviewing]);

    useEffect(() => {
        const suppressNativeMouseNavigation = (event: MouseEvent) => {
            if (navigationDirectionFromMouseButton(event.button) !== null) {
                event.preventDefault();
            }
        };

        const handleMouseUp = (event: MouseEvent) => {
            const direction = navigationDirectionFromMouseButton(event.button);
            if (direction === null) return;

            event.preventDefault();
            event.stopPropagation();

            if (isBlockingModalOpen()) return;

            const {
                pathname: currentPathname,
                database: currentDb,
                editor: currentEditor,
                navigate: currentNavigate,
            } = latestStateRef.current;

            const isEntryValid = (entry: NavigationHistoryEntry): boolean => {
                if (entry.pathname !== BROWSER_ROUTES.editor) {
                    return true;
                }
                if (!entry.connectionId || !currentDb?.isConnectionOpen(entry.connectionId)) {
                    return false;
                }
                if (!entry.tabId) return true;
                if (currentEditor?.hasOpenTab) {
                    return currentEditor.hasOpenTab(entry.connectionId, entry.tabId);
                }
                return (
                    entry.connectionId !== currentDb.activeConnectionId ||
                    Boolean(currentEditor?.tabs.some((tab) => tab.id === entry.tabId))
                );
            };

            const stepped = stepNavigationHistory(historyRef.current, direction, isEntryValid);
            if (!stepped) return;

            historyRef.current = stepped.state;
            pendingNavigationRef.current = {
                target: stepped.target,
                startEntry: normalizeNavigationEntry(
                    currentPathname,
                    currentDb?.activeConnectionId ?? null,
                    currentEditor?.activeTab?.id ?? null,
                ),
            };

            const {target} = stepped;
            if (target.pathname === BROWSER_ROUTES.editor && target.connectionId) {
                if (target.connectionId !== currentDb?.activeConnectionId) {
                    currentDb?.switchConnection(target.connectionId);
                }
                if (target.tabId) {
                    currentEditor?.setActiveTabId(target.tabId, {
                        connectionId: target.connectionId,
                    });
                }
                const targetEditorRoute = buildEditorRoute(target.connectionId);
                if (
                    !isEditorRoute(currentPathname) ||
                    (currentPathname !== BROWSER_ROUTES.editor &&
                        currentPathname !== targetEditorRoute)
                ) {
                    currentNavigate(targetEditorRoute);
                }
                return;
            }

            if (currentPathname !== target.pathname) {
                currentNavigate(target.pathname);
            }
        };

        window.addEventListener('mousedown', suppressNativeMouseNavigation, {capture: true});
        window.addEventListener('auxclick', suppressNativeMouseNavigation, {capture: true});
        window.addEventListener('mouseup', handleMouseUp, {capture: true});

        return () => {
            window.removeEventListener('mousedown', suppressNativeMouseNavigation, {capture: true});
            window.removeEventListener('auxclick', suppressNativeMouseNavigation, {capture: true});
            window.removeEventListener('mouseup', handleMouseUp, {capture: true});
        };
    }, []);
}
