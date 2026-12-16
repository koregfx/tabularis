import {useContext, useEffect, useState} from 'react';
import type {Monaco} from '@monaco-editor/react';
import type {NestedDatabaseData, SchemaData, TableInfo} from '@/contexts/DatabaseContext';
import {ensureMonaco} from '@/utils/monaco';
import {useDatabase} from './useDatabase';
import {SettingsContext} from '@/contexts/SettingsContext';
import {usesMultiDatabaseLayout, isSchemaBasedMultiDb} from '@/utils/database';
import {
    registerSqlAutocomplete,
    disposeSqlAutocomplete,
    getCachedSchemaTables,
    prefetchSchemaTables,
    type SqlAutocompleteOptions,
} from '@/utils/autocomplete';
import {
    collectAutocompleteSchemas,
    collectCrossSchemaTables,
    selectSchemasToPrefetch,
} from '@/utils/autocompleteSchemas';
import {useTabularisClient} from './useTabularisClient';

const EMPTY_TABLES: TableInfo[] = [];
const EMPTY_STRING_LIST: string[] = [];
const EMPTY_SCHEMA_DATA_MAP: Record<string, SchemaData> = {};
const EMPTY_NESTED_DATABASE_DATA_MAP: Record<string, NestedDatabaseData> = {};

type Options = {
    monaco?: Monaco | null;
    schema?: string | null;
    /** The database the editor's tab is scoped to (nested multi-db). When set,
     * autocomplete reads tables from this database's nested schema data. */
    database?: string | null;
    /** When false, skips registration (e.g. inactive notebook tabs). Defaults to true. */
    enabled?: boolean;
};

/**
 * Keeps the global SQL completion provider in sync with the active connection.
 * Pass `monaco` from the main editor when available; otherwise load it on demand.
 */
export function useSqlAutocompleteRegistration(connectionId: string | null, options?: Options) {
    const client = useTabularisClient();
    const {
        tables = EMPTY_TABLES,
        activeDriver = null,
        activeSchema = null,
        activeDatabaseName = null,
        activeCapabilities = null,
        schemas = EMPTY_STRING_LIST,
        selectedSchemas = EMPTY_STRING_LIST,
        schemaDataMap = EMPTY_SCHEMA_DATA_MAP,
        databaseDataMap = EMPTY_SCHEMA_DATA_MAP,
        nestedDatabaseDataMap = EMPTY_NESTED_DATABASE_DATA_MAP,
        selectedDatabases = EMPTY_STRING_LIST,
        loadNestedSchemaData,
        loadNestedSchemas,
    } = useDatabase();
    const settingsContext = useContext(SettingsContext);
    const keywordCase = settingsContext?.settings.autocompleteKeywordCase ?? 'match';
    const [prefetchVersion, setPrefetchVersion] = useState(0);

    const schema = options?.schema ?? activeSchema;
    const tabDatabase = options?.database ?? null;
    const defaultNamespace =
        schema ?? (activeCapabilities?.schemas === true ? null : activeDatabaseName);
    const isMultiDb = usesMultiDatabaseLayout(activeCapabilities, selectedDatabases);
    const isNestedMultiDb = isSchemaBasedMultiDb(activeCapabilities, selectedDatabases);
    const nestedDatabase = isNestedMultiDb
        ? (tabDatabase ?? activeDatabaseName ?? selectedDatabases[0] ?? null)
        : null;
    const nestedDbData = nestedDatabase ? nestedDatabaseDataMap[nestedDatabase] : undefined;

    const enabled = options?.enabled ?? true;

    // For a nested multi-db console, load the database's schema list and active
    // schema tables lazily if they have not been opened in the sidebar yet.
    useEffect(() => {
        if (!connectionId || !enabled || !isNestedMultiDb || !nestedDatabase) return;
        if (!nestedDbData || (!nestedDbData.schemasLoaded && !nestedDbData.isLoadingSchemas)) {
            void loadNestedSchemas?.(nestedDatabase, connectionId);
        }
        if (!schema) return;
        const schemaData = nestedDbData?.schemaDataMap[schema];
        if (!schemaData || (!schemaData.isLoaded && !schemaData.isLoading)) {
            void loadNestedSchemaData?.(nestedDatabase, schema, connectionId);
        }
    }, [
        connectionId,
        enabled,
        isNestedMultiDb,
        nestedDatabase,
        nestedDbData,
        schema,
        loadNestedSchemaData,
        loadNestedSchemas,
    ]);

    // Prefetch table listings across schemas so cross-schema queries autocomplete
    // without requiring the user to switch schemas or expand every sidebar node.
    useEffect(() => {
        if (!connectionId || !enabled || activeCapabilities?.schemas !== true) return;

        let toPrefetch: string[] = [];
        let prefetchDatabase: string | null = null;

        if (isNestedMultiDb) {
            if (!nestedDatabase || !nestedDbData?.schemasLoaded) return;
            prefetchDatabase = nestedDatabase;
            toPrefetch = selectSchemasToPrefetch({
                activeSchema: schema ?? nestedDbData.activeSchema ?? null,
                selectedSchemas: nestedDbData.selectedSchemas,
                schemas: nestedDbData.schemas,
                schemaDataMap: nestedDbData.schemaDataMap,
                isSchemaCached: (schemaName) =>
                    getCachedSchemaTables(connectionId, schemaName, nestedDatabase) !== null,
            });
        } else {
            toPrefetch = selectSchemasToPrefetch({
                activeSchema: schema,
                selectedSchemas,
                schemas,
                schemaDataMap,
                isSchemaCached: (schemaName) =>
                    getCachedSchemaTables(connectionId, schemaName) !== null,
            });
        }

        if (toPrefetch.length === 0) return;

        const controller = new AbortController();
        void prefetchSchemaTables(client, connectionId, toPrefetch, prefetchDatabase, {
            signal: controller.signal,
            onBatchLoaded: () => setPrefetchVersion((version) => version + 1),
        });
        return () => controller.abort();
    }, [
        client,
        connectionId,
        enabled,
        activeCapabilities?.schemas,
        isNestedMultiDb,
        nestedDatabase,
        nestedDbData,
        schema,
        schemas,
        selectedSchemas,
        schemaDataMap,
    ]);

    useEffect(() => {
        if (!connectionId || !enabled) return;

        let cancelled = false;

        const register = (monaco: Monaco) => {
            if (cancelled) return;

            let registrationSchema = defaultNamespace;
            let autocompleteOptions: SqlAutocompleteOptions | undefined;
            let effectiveTables = tables.map((table) =>
                defaultNamespace && !table.schema ? {...table, schema: defaultNamespace} : table,
            );

            if (activeCapabilities?.schemas && !isNestedMultiDb) {
                const orderedSchemas = collectAutocompleteSchemas({
                    activeSchema: schema,
                    selectedSchemas,
                    schemas,
                    schemaDataMap,
                });
                effectiveTables = collectCrossSchemaTables({
                    activeSchema: schema,
                    orderedSchemas,
                    schemaDataMap,
                    fallbackActiveTables: tables,
                    getCachedTables: (schemaName) =>
                        getCachedSchemaTables(connectionId, schemaName),
                });
                autocompleteOptions = {
                    schemas: orderedSchemas,
                    hasSchemas: true,
                };
            } else if (isNestedMultiDb) {
                const effectiveSchema = schema ?? nestedDbData?.activeSchema ?? null;
                registrationSchema = effectiveSchema;
                const orderedSchemas = collectAutocompleteSchemas({
                    activeSchema: effectiveSchema,
                    selectedSchemas: nestedDbData?.selectedSchemas,
                    schemas: nestedDbData?.schemas,
                    schemaDataMap: nestedDbData?.schemaDataMap,
                });
                effectiveTables = collectCrossSchemaTables({
                    activeSchema: effectiveSchema,
                    orderedSchemas,
                    schemaDataMap: nestedDbData?.schemaDataMap,
                    getCachedTables: (schemaName) =>
                        nestedDatabase
                            ? getCachedSchemaTables(connectionId, schemaName, nestedDatabase)
                            : null,
                });
                autocompleteOptions = {
                    schemas: orderedSchemas,
                    database: nestedDatabase,
                    hasSchemas: true,
                };
            } else if (isMultiDb) {
                effectiveTables = selectedDatabases.flatMap((db) =>
                    (databaseDataMap[db]?.tables ?? []).map((table) => ({
                        ...table,
                        schema: table.schema ?? db,
                    })),
                );
            }

            if (autocompleteOptions) {
                registerSqlAutocomplete(
                    monaco,
                    connectionId,
                    effectiveTables,
                    registrationSchema,
                    activeCapabilities ?? activeDriver ?? null,
                    client,
                    keywordCase,
                    activeDriver,
                    autocompleteOptions,
                );
            } else {
                registerSqlAutocomplete(
                    monaco,
                    connectionId,
                    effectiveTables,
                    registrationSchema,
                    activeCapabilities ?? activeDriver ?? null,
                    client,
                    keywordCase,
                    activeDriver,
                );
            }

            // E2E: expose the effective tables for tauri-wd tests.
            (window as unknown as Record<string, unknown>).__e2e_autocomplete_tables =
                effectiveTables;
        };

        const cleanup = () => {
            cancelled = true;
            disposeSqlAutocomplete();
        };

        if (options?.monaco) {
            register(options.monaco);
            return cleanup;
        }

        ensureMonaco()
            .then(register)
            .catch((error: unknown) => {
                console.error('Failed to initialize SQL autocomplete:', error);
            });
        return cleanup;
    }, [
        client,
        connectionId,
        enabled,
        options?.monaco,
        schema,
        defaultNamespace,
        tables,
        activeDriver,
        activeCapabilities,
        schemas,
        selectedSchemas,
        schemaDataMap,
        databaseDataMap,
        nestedDatabase,
        nestedDbData,
        isMultiDb,
        isNestedMultiDb,
        selectedDatabases,
        keywordCase,
        prefetchVersion,
    ]);
}
