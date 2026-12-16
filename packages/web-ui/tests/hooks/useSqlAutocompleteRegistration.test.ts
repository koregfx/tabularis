import {renderHook, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {Monaco} from '@monaco-editor/react';
import React from 'react';
import {DEFAULT_SETTINGS, SettingsContext, type Settings} from '@/contexts/SettingsContext';
import {useSqlAutocompleteRegistration} from '@/hooks/useSqlAutocompleteRegistration';
import {clearAutocompleteCache, registerSqlAutocomplete} from '@/utils/autocomplete';
import {useDatabase} from '@/hooks/useDatabase';

const clientMock = vi.hoisted(() => ({call: vi.fn()}));

vi.mock('@/hooks/useDatabase');
vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => clientMock,
}));
vi.mock('@/utils/autocomplete', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/autocomplete')>();
    return {
        ...actual,
        registerSqlAutocomplete: vi.fn(),
        disposeSqlAutocomplete: vi.fn(),
    };
});

const capabilities = {
    schemas: false,
    file_based: false,
    folder_based: false,
    single_database: false,
    no_connection_required: false,
};

const monaco = {} as Monaco;
const mockUseDatabase = vi.mocked(useDatabase);
const mockRegisterSqlAutocomplete = vi.mocked(registerSqlAutocomplete);

// A plain provider with a fixed value is enough: the hook only reads
// `settings`. `getSettings` is called on every render so a test can change
// the value and `rerender()`.
const createSettingsWrapper = (getSettings: () => Settings) =>
    function SettingsWrapper({children}: {children: React.ReactNode}) {
        return React.createElement(
            SettingsContext.Provider,
            {
                value: {
                    settings: getSettings(),
                    updateSetting: vi.fn().mockResolvedValue(undefined),
                    isLoading: false,
                    isLanguageReady: true,
                    isLanguageSettled: true,
                },
            },
            children,
        );
    };

const settingsWrapperFor = (overrides: Partial<Settings> = {}) =>
    createSettingsWrapper(() => ({...DEFAULT_SETTINGS, ...overrides}));

describe('useSqlAutocompleteRegistration', () => {
    beforeEach(() => {
        clearAutocompleteCache();
        vi.clearAllMocks();
    });

    it('associates flat tables with the active database', () => {
        mockUseDatabase.mockReturnValue({
            tables: [{name: 'Addresses'}],
            activeDriver: 'mysql',
            activeSchema: null,
            activeDatabaseName: 'Ops',
            activeCapabilities: capabilities,
            schemaDataMap: {},
            databaseDataMap: {},
            selectedDatabases: [],
        } as ReturnType<typeof useDatabase>);

        renderHook(() => useSqlAutocompleteRegistration('conn1', {monaco}), {
            wrapper: settingsWrapperFor({autocompleteKeywordCase: 'upper'}),
        });

        expect(mockRegisterSqlAutocomplete).toHaveBeenLastCalledWith(
            monaco,
            'conn1',
            [{name: 'Addresses', schema: 'Ops'}],
            'Ops',
            capabilities,
            expect.any(Object),
            'upper',
            'mysql',
        );
    });

    it('preserves each table database in multi-database mode', () => {
        mockUseDatabase.mockReturnValue({
            tables: [],
            activeDriver: 'mysql',
            activeSchema: null,
            activeDatabaseName: 'Ops',
            activeCapabilities: capabilities,
            schemaDataMap: {},
            databaseDataMap: {
                Ops: {tables: [{name: 'Addresses'}]},
                Archive: {tables: [{name: 'Addresses'}]},
            },
            selectedDatabases: ['Ops', 'Archive'],
        } as ReturnType<typeof useDatabase>);

        renderHook(() => useSqlAutocompleteRegistration('conn1', {monaco}), {
            wrapper: settingsWrapperFor({autocompleteKeywordCase: 'upper'}),
        });

        expect(mockRegisterSqlAutocomplete).toHaveBeenLastCalledWith(
            monaco,
            'conn1',
            [
                {name: 'Addresses', schema: 'Ops'},
                {name: 'Addresses', schema: 'Archive'},
            ],
            'Ops',
            capabilities,
            expect.any(Object),
            'upper',
            'mysql',
        );
    });

    describe('keyword case setting', () => {
        beforeEach(() => {
            mockUseDatabase.mockReturnValue({
                tables: [{name: 'Addresses'}],
                activeDriver: 'mysql',
                activeSchema: null,
                activeDatabaseName: 'Ops',
                activeCapabilities: capabilities,
                schemaDataMap: {},
                databaseDataMap: {},
                selectedDatabases: [],
            } as ReturnType<typeof useDatabase>);
        });

        const lastKeywordCase = () => mockRegisterSqlAutocomplete.mock.calls.at(-1)?.[6];

        it('passes the default setting (match) to the provider', () => {
            renderHook(() => useSqlAutocompleteRegistration('conn1', {monaco}), {
                wrapper: settingsWrapperFor(),
            });

            expect(lastKeywordCase()).toBe('match');
        });

        it('passes a forced setting to the provider', () => {
            renderHook(() => useSqlAutocompleteRegistration('conn1', {monaco}), {
                wrapper: settingsWrapperFor({autocompleteKeywordCase: 'lower'}),
            });

            expect(lastKeywordCase()).toBe('lower');
        });

        it('re-registers with the new value when the setting changes, without a remount', () => {
            let settings: Settings = {...DEFAULT_SETTINGS, autocompleteKeywordCase: 'upper'};
            const {rerender} = renderHook(() => useSqlAutocompleteRegistration('conn1', {monaco}), {
                wrapper: createSettingsWrapper(() => settings),
            });
            expect(lastKeywordCase()).toBe('upper');
            const callsBefore = mockRegisterSqlAutocomplete.mock.calls.length;

            settings = {...settings, autocompleteKeywordCase: 'lower'};
            rerender();

            expect(mockRegisterSqlAutocomplete.mock.calls.length).toBe(callsBefore + 1);
            expect(lastKeywordCase()).toBe('lower');
        });

        it('does not re-register when an unrelated setting changes', () => {
            let settings: Settings = {...DEFAULT_SETTINGS};
            const {rerender} = renderHook(() => useSqlAutocompleteRegistration('conn1', {monaco}), {
                wrapper: createSettingsWrapper(() => settings),
            });
            const callsBefore = mockRegisterSqlAutocomplete.mock.calls.length;

            settings = {...settings, fontSize: 18};
            rerender();

            expect(mockRegisterSqlAutocomplete.mock.calls.length).toBe(callsBefore);
        });
    });

    describe('cross-schema registration and prefetching', () => {
        const schemaCapabilities = {
            schemas: true,
            file_based: false,
            folder_based: false,
            single_database: false,
            no_connection_required: false,
            identifier_quote: '"',
            sql_dialect: 'postgres',
        };

        it('collects tables across all schemas and prefetches unloaded schemas without switching active schema', async () => {
            const allSchemas = [
                'public',
                'billing',
                'analytics',
                'inventory',
                'crm',
                'auth',
                'audit',
                'reporting',
                'catalog',
                'shipping',
                'warehouse',
            ];

            clientMock.call.mockImplementation(async (cmd: string, args: {schema?: string}) => {
                if (cmd === 'get_tables' && args.schema) {
                    return [{name: `${args.schema}_items`}];
                }
                return [];
            });

            mockUseDatabase.mockReturnValue({
                tables: [{name: 'users'}],
                activeDriver: 'postgresql',
                activeSchema: 'public',
                activeDatabaseName: 'app_db',
                activeCapabilities: schemaCapabilities,
                schemas: allSchemas,
                selectedSchemas: ['public', 'billing'],
                schemaDataMap: {
                    public: {
                        tables: [{name: 'users'}],
                        views: [],
                        routines: [],
                        triggers: [],
                        isLoading: false,
                        isLoaded: true,
                    },
                    billing: {
                        tables: [{name: 'invoices'}],
                        views: [],
                        routines: [],
                        triggers: [],
                        isLoading: false,
                        isLoaded: true,
                    },
                },
                databaseDataMap: {},
                nestedDatabaseDataMap: {},
                selectedDatabases: [],
            } as unknown as ReturnType<typeof useDatabase>);

            renderHook(() => useSqlAutocompleteRegistration('conn-pg', {monaco}), {
                wrapper: settingsWrapperFor(),
            });

            await waitFor(() => {
                const lastCall = mockRegisterSqlAutocomplete.mock.calls.at(-1);
                const registeredTables = lastCall?.[2] ?? [];
                expect(registeredTables.length).toBe(11);
            });

            const lastCall = mockRegisterSqlAutocomplete.mock.calls.at(-1);
            expect(lastCall?.[2]).toEqual(
                expect.arrayContaining([
                    {name: 'users', schema: 'public'},
                    {name: 'invoices', schema: 'billing'},
                    {name: 'warehouse_items', schema: 'warehouse'},
                ]),
            );
            expect(lastCall?.[3]).toBe('public');
            expect(lastCall?.[8]).toEqual({
                schemas: allSchemas,
                hasSchemas: true,
            });
        });

        it('continues registering remaining schemas even if one schema get_tables fails', async () => {
            clientMock.call.mockImplementation(async (cmd: string, args: {schema?: string}) => {
                if (cmd === 'get_tables' && args.schema === 'restricted') {
                    throw new Error('permission denied for schema restricted');
                }
                if (cmd === 'get_tables' && args.schema === 'sales') {
                    return [{name: 'orders'}];
                }
                return [];
            });

            mockUseDatabase.mockReturnValue({
                tables: [{name: 'users'}],
                activeDriver: 'custom-pg-plugin',
                activeSchema: 'public',
                activeDatabaseName: 'app_db',
                activeCapabilities: schemaCapabilities,
                schemas: ['public', 'restricted', 'sales'],
                selectedSchemas: ['public'],
                schemaDataMap: {
                    public: {
                        tables: [{name: 'users'}],
                        views: [],
                        routines: [],
                        triggers: [],
                        isLoading: false,
                        isLoaded: true,
                    },
                },
                databaseDataMap: {},
                nestedDatabaseDataMap: {},
                selectedDatabases: [],
            } as unknown as ReturnType<typeof useDatabase>);

            renderHook(() => useSqlAutocompleteRegistration('conn-err', {monaco}), {
                wrapper: settingsWrapperFor(),
            });

            await waitFor(() => {
                const lastCall = mockRegisterSqlAutocomplete.mock.calls.at(-1);
                const registeredTables = lastCall?.[2] ?? [];
                expect(registeredTables).toEqual([
                    {name: 'users', schema: 'public'},
                    {name: 'orders', schema: 'sales'},
                ]);
            });
        });

        it('collects and prefetches cross-schema tables scoped to the tab database in nested multi-db mode', async () => {
            const loadNestedSchemas = vi.fn().mockResolvedValue(undefined);
            const loadNestedSchemaData = vi.fn().mockResolvedValue(undefined);

            clientMock.call.mockImplementation(async (cmd: string, args: {schema?: string}) => {
                if (cmd === 'get_tables' && args.schema === 'billing') {
                    return [{name: 'invoices'}];
                }
                return [];
            });

            mockUseDatabase.mockReturnValue({
                tables: [],
                activeDriver: 'postgresql',
                activeSchema: null,
                activeDatabaseName: 'primary_db',
                activeCapabilities: schemaCapabilities,
                schemas: [],
                selectedSchemas: [],
                schemaDataMap: {},
                databaseDataMap: {},
                nestedDatabaseDataMap: {
                    secondary_db: {
                        schemas: ['public', 'billing'],
                        schemasLoaded: true,
                        isLoadingSchemas: false,
                        selectedSchemas: ['public'],
                        activeSchema: 'public',
                        needsSchemaSelection: false,
                        schemaDataMap: {
                            public: {
                                tables: [{name: 'only_secondary'}],
                                views: [],
                                routines: [],
                                triggers: [],
                                isLoading: false,
                                isLoaded: true,
                            },
                        },
                    },
                },
                selectedDatabases: ['primary_db', 'secondary_db'],
                loadNestedSchemas,
                loadNestedSchemaData,
            } as unknown as ReturnType<typeof useDatabase>);

            renderHook(
                () =>
                    useSqlAutocompleteRegistration('conn-nested', {
                        monaco,
                        database: 'secondary_db',
                        schema: 'public',
                    }),
                {wrapper: settingsWrapperFor()},
            );

            await waitFor(() => {
                const lastCall = mockRegisterSqlAutocomplete.mock.calls.at(-1);
                const registeredTables = lastCall?.[2] ?? [];
                expect(registeredTables).toEqual([
                    {name: 'only_secondary', schema: 'public'},
                    {name: 'invoices', schema: 'billing'},
                ]);
            });

            expect(clientMock.call).toHaveBeenCalledWith('get_tables', {
                connectionId: 'conn-nested',
                schema: 'billing',
                database: 'secondary_db',
            });
            const lastCall = mockRegisterSqlAutocomplete.mock.calls.at(-1);
            expect(lastCall?.[8]).toEqual({
                schemas: ['public', 'billing'],
                database: 'secondary_db',
                hasSchemas: true,
            });
        });
    });
});
