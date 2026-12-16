import {act, renderHook} from '@testing-library/react';
import React from 'react';
import {MemoryRouter, useLocation, useNavigate} from 'react-router-dom';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {DatabaseContext, type DatabaseContextType} from '@/contexts/DatabaseContext';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {useEscapeKey} from '@/hooks/useEscapeKey';
import {useMouseNavigation} from '@/hooks/useMouseNavigation';
import type {Tab} from '@/types/editor';

interface HarnessState {
    activeConnectionId: string | null;
    openConnections: Set<string>;
    tabsByConnection: Record<string, Tab[]>;
    activeTabByConnection: Record<string, string>;
    previewingByConnection: Record<string, string | null>;
}

const makeTab = (id: string, connectionId: string): Tab => ({
    id,
    title: id,
    type: 'console',
    query: '',
    result: null,
    isLoading: false,
    connectionId,
});

function dispatchMouseButton(
    type: 'mousedown' | 'mouseup' | 'auxclick',
    button: number,
): MouseEvent {
    const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button,
    });
    window.dispatchEvent(event);
    return event;
}

function setupHarness(initialRoute = '/connections', initialState?: Partial<HarnessState>) {
    let state: HarnessState = {
        activeConnectionId: null,
        openConnections: new Set(['conn-1', 'conn-2']),
        tabsByConnection: {
            'conn-1': [
                makeTab('tab-1', 'conn-1'),
                makeTab('tab-2', 'conn-1'),
                makeTab('tab-3', 'conn-1'),
            ],
            'conn-2': [makeTab('tab-a', 'conn-2'), makeTab('tab-b', 'conn-2')],
        },
        activeTabByConnection: {
            'conn-1': 'tab-1',
            'conn-2': 'tab-a',
        },
        previewingByConnection: {},
        ...initialState,
    };

    const switchConnectionSpy = vi.fn((connId: string) => {
        state = {...state, activeConnectionId: connId};
    });

    const setActiveTabIdSpy = vi.fn(
        (tabId: string, options?: {preview?: boolean; connectionId?: string}) => {
            const targetConn = options?.connectionId ?? state.activeConnectionId;
            if (!targetConn) return;
            state = {
                ...state,
                activeTabByConnection: {...state.activeTabByConnection, [targetConn]: tabId},
                previewingByConnection: {
                    ...state.previewingByConnection,
                    [targetConn]: options?.preview ? tabId : null,
                },
            };
        },
    );

    const buildDatabaseValue = (): DatabaseContextType =>
        ({
            activeConnectionId: state.activeConnectionId,
            isConnectionOpen: (id: string) => state.openConnections.has(id),
            switchConnection: switchConnectionSpy,
        }) as unknown as DatabaseContextType;

    const buildEditorValue = (): EditorContextType => {
        const currentTabs = state.activeConnectionId
            ? (state.tabsByConnection[state.activeConnectionId] ?? [])
            : [];
        const currentTabId = state.activeConnectionId
            ? (state.activeTabByConnection[state.activeConnectionId] ?? null)
            : null;
        const currentTab = currentTabs.find((tab) => tab.id === currentTabId) ?? null;

        return {
            tabs: currentTabs,
            activeTabId: currentTabId,
            activeTab: currentTab,
            setActiveTabId: setActiveTabIdSpy,
            hasOpenTab: (connectionId: string, tabId: string) =>
                (state.tabsByConnection[connectionId] ?? []).some((tab) => tab.id === tabId),
            isTabPreviewing: (connectionId: string, tabId: string) =>
                state.previewingByConnection[connectionId] === tabId,
        } as unknown as EditorContextType;
    };

    const wrapper = ({children}: {children: React.ReactNode}) =>
        React.createElement(
            MemoryRouter,
            {initialEntries: [initialRoute]},
            React.createElement(
                DatabaseContext.Provider,
                {value: buildDatabaseValue()},
                React.createElement(EditorContext.Provider, {value: buildEditorValue()}, children),
            ),
        );

    const hook = renderHook(
        () => {
            useMouseNavigation();
            const location = useLocation();
            const navigate = useNavigate();
            return {location, navigate};
        },
        {wrapper},
    );

    const updateState = (updater: (prev: HarnessState) => HarnessState) => {
        act(() => {
            state = updater(state);
            hook.rerender();
        });
    };

    return {
        hook,
        getState: () => state,
        updateState,
        switchConnectionSpy,
        setActiveTabIdSpy,
    };
}

describe('useMouseNavigation', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
        vi.clearAllMocks();
    });

    it('navigates backward and forward across routes with mouse side buttons 3 and 4', () => {
        const {hook, updateState} = setupHarness('/connections');

        act(() => {
            hook.result.current.navigate('/connections/conn-1/editor');
        });
        updateState((prev) => ({...prev, activeConnectionId: 'conn-1'}));

        act(() => {
            hook.result.current.navigate('/settings');
        });
        expect(hook.result.current.location.pathname).toBe('/settings');

        act(() => {
            dispatchMouseButton('mouseup', 3);
        });
        hook.rerender();
        expect(hook.result.current.location.pathname).toBe('/connections/conn-1/editor');

        act(() => {
            dispatchMouseButton('mouseup', 3);
        });
        hook.rerender();
        expect(hook.result.current.location.pathname).toBe('/connections');

        act(() => {
            dispatchMouseButton('mouseup', 4);
        });
        hook.rerender();
        expect(hook.result.current.location.pathname).toBe('/connections/conn-1/editor');

        act(() => {
            dispatchMouseButton('mouseup', 4);
        });
        hook.rerender();
        expect(hook.result.current.location.pathname).toBe('/settings');
    });

    it('navigates backward and forward across tabs within the same connection', () => {
        const {hook, getState, updateState, setActiveTabIdSpy} = setupHarness(
            '/connections/conn-1/editor',
            {activeConnectionId: 'conn-1'},
        );

        updateState((prev) => ({
            ...prev,
            activeTabByConnection: {...prev.activeTabByConnection, 'conn-1': 'tab-2'},
        }));
        updateState((prev) => ({
            ...prev,
            activeTabByConnection: {...prev.activeTabByConnection, 'conn-1': 'tab-3'},
        }));

        expect(getState().activeTabByConnection['conn-1']).toBe('tab-3');

        act(() => {
            dispatchMouseButton('mouseup', 3);
        });
        hook.rerender();
        expect(setActiveTabIdSpy).toHaveBeenLastCalledWith('tab-2', {connectionId: 'conn-1'});
        expect(getState().activeTabByConnection['conn-1']).toBe('tab-2');

        act(() => {
            dispatchMouseButton('mouseup', 3);
        });
        hook.rerender();
        expect(setActiveTabIdSpy).toHaveBeenLastCalledWith('tab-1', {connectionId: 'conn-1'});
        expect(getState().activeTabByConnection['conn-1']).toBe('tab-1');

        act(() => {
            dispatchMouseButton('mouseup', 4);
        });
        hook.rerender();
        expect(getState().activeTabByConnection['conn-1']).toBe('tab-2');
    });

    it('switches both connection and tab when stepping across open connections', () => {
        const {hook, getState, updateState, switchConnectionSpy, setActiveTabIdSpy} = setupHarness(
            '/connections/conn-1/editor',
            {activeConnectionId: 'conn-1'},
        );

        updateState((prev) => ({
            ...prev,
            activeConnectionId: 'conn-2',
            activeTabByConnection: {...prev.activeTabByConnection, 'conn-2': 'tab-b'},
        }));
        act(() => {
            hook.result.current.navigate('/connections/conn-2/editor');
        });
        hook.rerender();

        act(() => {
            dispatchMouseButton('mouseup', 3);
        });
        hook.rerender();

        expect(switchConnectionSpy).toHaveBeenCalledWith('conn-1');
        expect(setActiveTabIdSpy).toHaveBeenCalledWith('tab-1', {connectionId: 'conn-1'});
        expect(getState().activeConnectionId).toBe('conn-1');
        expect(getState().activeTabByConnection['conn-1']).toBe('tab-1');
        expect(hook.result.current.location.pathname).toBe('/connections/conn-1/editor');
    });

    it('skips closed tabs and disconnected connections gracefully', () => {
        const {hook, getState, updateState} = setupHarness('/connections');

        act(() => {
            hook.result.current.navigate('/connections/conn-1/editor');
        });
        updateState((prev) => ({
            ...prev,
            activeConnectionId: 'conn-1',
            activeTabByConnection: {...prev.activeTabByConnection, 'conn-1': 'tab-1'},
        }));
        updateState((prev) => ({
            ...prev,
            activeTabByConnection: {...prev.activeTabByConnection, 'conn-1': 'tab-2'},
        }));
        updateState((prev) => ({
            ...prev,
            activeTabByConnection: {...prev.activeTabByConnection, 'conn-1': 'tab-3'},
        }));

        // Close tab-2 while on tab-3 -> Back must skip tab-2 and land on tab-1.
        updateState((prev) => ({
            ...prev,
            tabsByConnection: {
                ...prev.tabsByConnection,
                'conn-1': prev.tabsByConnection['conn-1'].filter((tab) => tab.id !== 'tab-2'),
            },
        }));

        act(() => {
            dispatchMouseButton('mouseup', 3);
        });
        hook.rerender();
        expect(getState().activeTabByConnection['conn-1']).toBe('tab-1');

        // Navigate to /settings and disconnect conn-1 -> Back skips conn-1 and lands on /connections.
        act(() => {
            hook.result.current.navigate('/settings');
        });
        updateState((prev) => {
            const nextOpen = new Set(prev.openConnections);
            nextOpen.delete('conn-1');
            return {...prev, openConnections: nextOpen, activeConnectionId: null};
        });

        act(() => {
            dispatchMouseButton('mouseup', 3);
        });
        hook.rerender();
        expect(hook.result.current.location.pathname).toBe('/connections');
    });

    it('ignores transient Ctrl+Tab preview switches until selection is committed', () => {
        const {hook, getState, updateState} = setupHarness('/connections/conn-1/editor', {
            activeConnectionId: 'conn-1',
        });

        // Preview tab-2, then preview tab-3, then commit tab-3.
        updateState((prev) => ({
            ...prev,
            activeTabByConnection: {...prev.activeTabByConnection, 'conn-1': 'tab-2'},
            previewingByConnection: {'conn-1': 'tab-2'},
        }));
        updateState((prev) => ({
            ...prev,
            activeTabByConnection: {...prev.activeTabByConnection, 'conn-1': 'tab-3'},
            previewingByConnection: {'conn-1': 'tab-3'},
        }));
        updateState((prev) => ({
            ...prev,
            previewingByConnection: {'conn-1': null},
        }));

        // Stepping back jumps directly from tab-3 to tab-1, skipping previewed tab-2.
        act(() => {
            dispatchMouseButton('mouseup', 3);
        });
        hook.rerender();
        expect(getState().activeTabByConnection['conn-1']).toBe('tab-1');
    });

    it('prevents default browser/webview behavior for mouse buttons 3 and 4 and ignores other buttons', () => {
        setupHarness('/connections');

        for (const button of [3, 4]) {
            for (const eventType of ['mousedown', 'mouseup', 'auxclick'] as const) {
                let prevented = false;
                act(() => {
                    const event = dispatchMouseButton(eventType, button);
                    prevented = event.defaultPrevented;
                });
                expect(prevented).toBe(true);
            }
        }

        for (const button of [0, 1, 2]) {
            let prevented = false;
            act(() => {
                const event = dispatchMouseButton('mouseup', button);
                prevented = event.defaultPrevented;
            });
            expect(prevented).toBe(false);
        }
    });

    it('suppresses navigation when a modal dialog or escape-key modal is open', () => {
        const {hook} = setupHarness('/connections');
        act(() => {
            hook.result.current.navigate('/settings');
        });
        expect(hook.result.current.location.pathname).toBe('/settings');

        // Case 1: DOM dialog element open
        const dialog = document.createElement('div');
        dialog.setAttribute('role', 'dialog');
        document.body.appendChild(dialog);

        let prevented = false;
        act(() => {
            prevented = dispatchMouseButton('mouseup', 3).defaultPrevented;
        });
        hook.rerender();
        expect(prevented).toBe(true);
        expect(hook.result.current.location.pathname).toBe('/settings');

        dialog.remove();

        // Case 2: Modal registered via useEscapeKey
        const modalHook = renderHook(() => useEscapeKey(true, vi.fn()));
        act(() => {
            dispatchMouseButton('mouseup', 3);
        });
        hook.rerender();
        expect(hook.result.current.location.pathname).toBe('/settings');

        modalHook.unmount();

        // Once closed, Back navigates normally.
        act(() => {
            dispatchMouseButton('mouseup', 3);
        });
        hook.rerender();
        expect(hook.result.current.location.pathname).toBe('/connections');
    });
});
