import {describe, it, expect} from 'vitest';
import type {DriverCapabilities} from '@/types/plugins';
import {
    buildQualifiedTableInsert,
    collectAutocompleteSchemas,
    collectCrossSchemaTables,
    isSystemSchema,
    matchQualifiedDot,
    resolveTableInScope,
    selectSchemasToPrefetch,
} from '@/utils/autocompleteSchemas';

const pluginCapabilities = (overrides: Partial<DriverCapabilities>): DriverCapabilities => ({
    schemas: true,
    views: true,
    routines: false,
    file_based: false,
    folder_based: false,
    identifier_quote: '"',
    alter_primary_key: false,
    ...overrides,
});

describe('autocompleteSchemas', () => {
    describe('isSystemSchema', () => {
        it('recognizes PostgreSQL catalog and temporary schemas case-insensitively', () => {
            expect(isSystemSchema('pg_catalog')).toBe(true);
            expect(isSystemSchema('PG_CATALOG')).toBe(true);
            expect(isSystemSchema('information_schema')).toBe(true);
            expect(isSystemSchema('pg_toast')).toBe(true);
            expect(isSystemSchema('pg_temp_3')).toBe(true);
            expect(isSystemSchema('pg_toast_temp_12')).toBe(true);
        });

        it('treats regular user schemas as non-system', () => {
            expect(isSystemSchema('public')).toBe(false);
            expect(isSystemSchema('billing')).toBe(false);
            expect(isSystemSchema('pg_analytics')).toBe(false);
        });
    });

    describe('collectAutocompleteSchemas', () => {
        it('orders active schema first, then selected, then remaining schemas and schemaDataMap keys', () => {
            const ordered = collectAutocompleteSchemas({
                activeSchema: 'core',
                selectedSchemas: ['billing', 'core', 'analytics'],
                schemas: ['analytics', 'billing', 'core', 'reporting', 'audit'],
                schemaDataMap: {
                    legacy: {tables: []},
                    core: {tables: []},
                },
            });

            expect(ordered).toEqual([
                'core',
                'billing',
                'analytics',
                'reporting',
                'audit',
                'legacy',
            ]);
        });

        it('ignores empty schema names and deduplicates case-insensitively', () => {
            const ordered = collectAutocompleteSchemas({
                activeSchema: 'Public',
                selectedSchemas: ['', 'public', 'Sales'],
                schemas: ['sales', ''],
            });

            expect(ordered).toEqual(['Public', 'Sales']);
        });
    });

    describe('selectSchemasToPrefetch', () => {
        it('skips loaded, loading, and cached schemas and excludes system schemas unless selected', () => {
            const result = selectSchemasToPrefetch({
                activeSchema: 'public',
                selectedSchemas: ['public', 'pg_catalog', 'billing'],
                schemas: [
                    'public',
                    'billing',
                    'analytics',
                    'inventory',
                    'pg_catalog',
                    'information_schema',
                    'pg_temp_1',
                ],
                schemaDataMap: {
                    public: {isLoaded: true},
                    billing: {isLoading: true},
                },
                isSchemaCached: (schema) => schema === 'analytics',
            });

            expect(result).toEqual(['pg_catalog', 'inventory']);
        });

        it('caps prefetched schemas at maxSchemas', () => {
            const manySchemas = Array.from({length: 50}, (_, index) => `schema_${index + 1}`);
            const result = selectSchemasToPrefetch({
                activeSchema: 'schema_1',
                schemas: manySchemas,
                schemaDataMap: {schema_1: {isLoaded: true}},
                isSchemaCached: () => false,
                maxSchemas: 10,
            });

            expect(result).toHaveLength(10);
            expect(result[0]).toBe('schema_2');
            expect(result[9]).toBe('schema_11');
        });
    });

    describe('collectCrossSchemaTables', () => {
        it('merges loaded and cached tables across 11 schemas with active schema first', () => {
            const schemaNames = Array.from({length: 11}, (_, index) => `s${index + 1}`);
            const orderedSchemas = collectAutocompleteSchemas({
                activeSchema: 's5',
                schemas: schemaNames,
            });

            const tables = collectCrossSchemaTables({
                activeSchema: 's5',
                orderedSchemas,
                schemaDataMap: {
                    s5: {isLoaded: true, tables: [{name: 'users'}]},
                    s1: {isLoaded: true, tables: [{name: 'accounts'}]},
                },
                getCachedTables: (schema) =>
                    schema === 's5' || schema === 's1' ? null : [{name: `${schema}_tbl`, schema}],
            });

            expect(tables).toHaveLength(11);
            expect(tables[0]).toEqual({name: 'users', schema: 's5'});
            expect(tables[1]).toEqual({name: 'accounts', schema: 's1'});
            expect(tables[10]).toEqual({name: 's11_tbl', schema: 's11'});
        });

        it('falls back to fallbackActiveTables when active schema is missing from schemaDataMap', () => {
            const tables = collectCrossSchemaTables({
                activeSchema: 'public',
                orderedSchemas: ['public', 'billing'],
                schemaDataMap: {
                    billing: {isLoaded: true, tables: [{name: 'invoices'}]},
                },
                fallbackActiveTables: [{name: 'orders'}],
            });

            expect(tables).toEqual([
                {name: 'orders', schema: 'public'},
                {name: 'invoices', schema: 'billing'},
            ]);
        });
    });

    describe('resolveTableInScope', () => {
        const tables = [
            {name: 'users', schema: 'public'},
            {name: 'users', schema: 'billing'},
            {name: 'Orders', schema: 'Sales'},
            {name: 'orders', schema: 'Sales'},
        ];

        it('prefers the active schema for unqualified references', () => {
            expect(resolveTableInScope(tables, 'users', undefined, 'public')).toEqual([
                {name: 'users', schema: 'public'},
            ]);
            expect(resolveTableInScope(tables, 'users', undefined, 'billing')).toEqual([
                {name: 'users', schema: 'billing'},
            ]);
        });

        it('resolves explicit schema.table references including exact case matches', () => {
            expect(resolveTableInScope(tables, 'Orders', 'Sales', 'public')).toEqual([
                {name: 'Orders', schema: 'Sales'},
            ]);
            expect(resolveTableInScope(tables, 'orders', 'Sales', 'public')).toEqual([
                {name: 'orders', schema: 'Sales'},
            ]);
        });

        it('falls back to synthetic reference when table is not preloaded', () => {
            expect(resolveTableInScope(tables, 'events', 'archive', 'public')).toEqual([
                {name: 'events', schema: 'archive'},
            ]);
        });
    });

    describe('matchQualifiedDot', () => {
        it('matches unquoted and quoted schema.table. prefixes', () => {
            expect(matchQualifiedDot('SELECT billing.invoices.')).toEqual({
                schema: 'billing',
                table: 'invoices',
                partialColumn: '',
            });
            expect(matchQualifiedDot('SELECT "my-schema"."Order Items".col')).toEqual({
                schema: 'my-schema',
                table: 'Order Items',
                partialColumn: 'col',
            });
            expect(matchQualifiedDot('SELECT `Sales`.`Line``Items`.')).toEqual({
                schema: 'Sales',
                table: 'Line`Items',
                partialColumn: '',
            });
            expect(matchQualifiedDot('SELECT [dbo].[Order]]Items].id')).toEqual({
                schema: 'dbo',
                table: 'Order]Items',
                partialColumn: 'id',
            });
        });

        it('does not match numeric literals or single-dot qualifiers', () => {
            expect(matchQualifiedDot('SELECT 1.2.')).toBeNull();
            expect(matchQualifiedDot('SELECT users.')).toBeNull();
        });
    });

    describe('buildQualifiedTableInsert', () => {
        const baseRange = {
            startLineNumber: 1,
            endLineNumber: 1,
            startColumn: 15,
            endColumn: 18,
        };

        it('quotes each segment only when required by the dialect', () => {
            const pgCaps = pluginCapabilities({identifier_quote: '"', sql_dialect: 'postgres'});
            expect(
                buildQualifiedTableInsert(
                    'billing',
                    'invoices',
                    pgCaps,
                    baseRange,
                    'SELECT * FROM inv',
                    null,
                    () => '',
                ),
            ).toEqual({
                insertText: 'billing.invoices',
                filterText: 'billing.invoices',
                range: baseRange,
            });

            expect(
                buildQualifiedTableInsert(
                    'Sales Analytics',
                    'Order Items',
                    pgCaps,
                    baseRange,
                    'SELECT * FROM Ord',
                    null,
                    () => '',
                ),
            ).toEqual({
                insertText: '"Sales Analytics"."Order Items"',
                filterText: 'Sales Analytics.Order Items',
                range: baseRange,
            });
        });

        it('handles custom plugin bracket quoting and Oracle uppercase rules', () => {
            const mssqlPlugin = pluginCapabilities({identifier_quote: '[', sql_dialect: 'mssql'});
            expect(
                buildQualifiedTableInsert(
                    'Sales Ops',
                    'Order Items',
                    mssqlPlugin,
                    baseRange,
                    'SELECT * FROM Sal',
                    null,
                    () => '',
                ).insertText,
            ).toBe('[Sales Ops].[Order Items]');

            const oraclePlugin = pluginCapabilities({identifier_quote: '"', sql_dialect: 'oracle'});
            expect(
                buildQualifiedTableInsert(
                    'HR',
                    'audit_log',
                    oraclePlugin,
                    baseRange,
                    'SELECT * FROM aud',
                    null,
                    () => '',
                ).insertText,
            ).toBe('HR."audit_log"');
        });

        it('swallows opened and auto-closed identifier quotes', () => {
            const pgCaps = pluginCapabilities({identifier_quote: '"', sql_dialect: 'postgres'});
            const result = buildQualifiedTableInsert(
                'Sales',
                'Order Items',
                pgCaps,
                {startLineNumber: 1, endLineNumber: 1, startColumn: 16, endColumn: 19},
                'SELECT * FROM "Ord',
                15,
                (column) => (column === 19 ? '"' : ''),
            );

            expect(result).toEqual({
                insertText: '"Sales"."Order Items"',
                filterText: '"Sales.Order Items',
                range: {startLineNumber: 1, endLineNumber: 1, startColumn: 15, endColumn: 20},
            });
        });
    });
});
