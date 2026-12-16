import {describe, it, expect} from 'vitest';
import {
    areNavigationEntriesEqual,
    createNavigationHistory,
    MOUSE_BUTTON_BACK,
    MOUSE_BUTTON_FORWARD,
    navigationDirectionFromMouseButton,
    normalizeNavigationEntry,
    recordNavigationEntry,
    stepNavigationHistory,
} from '@/utils/navigationHistory';

describe('navigationHistory', () => {
    describe('navigationDirectionFromMouseButton', () => {
        it('maps side buttons 3 and 4 to back and forward', () => {
            expect(navigationDirectionFromMouseButton(MOUSE_BUTTON_BACK)).toBe('back');
            expect(navigationDirectionFromMouseButton(MOUSE_BUTTON_FORWARD)).toBe('forward');
        });

        it('ignores standard mouse buttons', () => {
            expect(navigationDirectionFromMouseButton(0)).toBeNull();
            expect(navigationDirectionFromMouseButton(1)).toBeNull();
            expect(navigationDirectionFromMouseButton(2)).toBeNull();
            expect(navigationDirectionFromMouseButton(5)).toBeNull();
        });
    });

    describe('normalizeNavigationEntry', () => {
        it('canonicalizes editor routes and preserves connection and tab ids', () => {
            expect(normalizeNavigationEntry('/editor', 'conn-1', 'tab-1')).toEqual({
                pathname: '/editor',
                connectionId: 'conn-1',
                tabId: 'tab-1',
            });
            expect(
                normalizeNavigationEntry('/connections/conn-1/editor', 'conn-1', 'tab-1'),
            ).toEqual({
                pathname: '/editor',
                connectionId: 'conn-1',
                tabId: 'tab-1',
            });
        });

        it('clears connection and tab ids on non-editor routes', () => {
            expect(normalizeNavigationEntry('/settings', 'conn-1', 'tab-1')).toEqual({
                pathname: '/settings',
                connectionId: null,
                tabId: null,
            });
        });
    });

    describe('recordNavigationEntry', () => {
        it('deduplicates consecutive identical entries', () => {
            let state = createNavigationHistory();
            const entry = normalizeNavigationEntry('/connections', null, null);
            state = recordNavigationEntry(state, entry);
            const next = recordNavigationEntry(state, {...entry});

            expect(next).toBe(state);
            expect(next.entries).toHaveLength(1);
            expect(next.index).toBe(0);
        });

        it('refines unsettled editor placeholders in place once connection and tab load', () => {
            let state = createNavigationHistory();
            state = recordNavigationEntry(
                state,
                normalizeNavigationEntry('/connections', null, null),
            );
            state = recordNavigationEntry(state, normalizeNavigationEntry('/editor', null, null));
            state = recordNavigationEntry(
                state,
                normalizeNavigationEntry('/editor', 'conn-1', null),
            );
            state = recordNavigationEntry(
                state,
                normalizeNavigationEntry('/editor', 'conn-1', 'tab-1'),
            );

            expect(state.entries).toEqual([
                {pathname: '/connections', connectionId: null, tabId: null},
                {pathname: '/editor', connectionId: 'conn-1', tabId: 'tab-1'},
            ]);
            expect(state.index).toBe(1);
        });

        it('truncates forward history when navigating to a new target after stepping back', () => {
            let state = createNavigationHistory();
            state = recordNavigationEntry(state, {
                pathname: '/connections',
                connectionId: null,
                tabId: null,
            });
            state = recordNavigationEntry(state, {
                pathname: '/editor',
                connectionId: 'c1',
                tabId: 't1',
            });
            state = recordNavigationEntry(state, {
                pathname: '/settings',
                connectionId: null,
                tabId: null,
            });

            const stepped = stepNavigationHistory(state, 'back');
            expect(stepped).not.toBeNull();

            const branched = recordNavigationEntry(stepped!.state, {
                pathname: '/mcp',
                connectionId: null,
                tabId: null,
            });

            expect(branched.entries).toEqual([
                {pathname: '/connections', connectionId: null, tabId: null},
                {pathname: '/editor', connectionId: 'c1', tabId: 't1'},
                {pathname: '/mcp', connectionId: null, tabId: null},
            ]);
            expect(branched.index).toBe(2);
        });

        it('caps retained entries at maxEntries and keeps index at the tail', () => {
            let state = createNavigationHistory();
            for (let i = 0; i < 5; i++) {
                state = recordNavigationEntry(
                    state,
                    {pathname: `/route-${i}`, connectionId: null, tabId: null},
                    3,
                );
            }

            expect(state.entries.map((entry) => entry.pathname)).toEqual([
                '/route-2',
                '/route-3',
                '/route-4',
            ]);
            expect(state.index).toBe(2);
        });
    });

    describe('stepNavigationHistory', () => {
        const entries = [
            {pathname: '/connections', connectionId: null, tabId: null},
            {pathname: '/editor', connectionId: 'c1', tabId: 't1'},
            {pathname: '/editor', connectionId: 'c1', tabId: 't2'},
            {pathname: '/settings', connectionId: null, tabId: null},
        ];

        it('steps backward and forward through valid entries', () => {
            const initial = {entries, index: 3};

            const back1 = stepNavigationHistory(initial, 'back');
            expect(back1?.target).toEqual(entries[2]);
            expect(back1?.state.index).toBe(2);

            const back2 = stepNavigationHistory(back1!.state, 'back');
            expect(back2?.target).toEqual(entries[1]);
            expect(back2?.state.index).toBe(1);

            const forward = stepNavigationHistory(back2!.state, 'forward');
            expect(forward?.target).toEqual(entries[2]);
            expect(forward?.state.index).toBe(2);
        });

        it('skips invalid entries such as closed tabs or disconnected connections', () => {
            const initial = {entries, index: 3};
            const stepped = stepNavigationHistory(
                initial,
                'back',
                (entry) => !(entry.tabId === 't2' || entry.tabId === 't1'),
            );

            expect(stepped?.target).toEqual(entries[0]);
            expect(stepped?.state.index).toBe(0);
        });

        it('returns null at history boundaries or when no candidate is valid', () => {
            expect(stepNavigationHistory({entries, index: 0}, 'back')).toBeNull();
            expect(stepNavigationHistory({entries, index: 3}, 'forward')).toBeNull();
            expect(stepNavigationHistory(createNavigationHistory(), 'back')).toBeNull();
            expect(stepNavigationHistory({entries, index: 1}, 'forward', () => false)).toBeNull();
        });

        it('compares entries accurately', () => {
            expect(areNavigationEntriesEqual(entries[1], {...entries[1]})).toBe(true);
            expect(areNavigationEntriesEqual(entries[1], entries[2])).toBe(false);
        });
    });
});
