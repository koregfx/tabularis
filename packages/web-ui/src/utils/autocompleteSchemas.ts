import type {TableInfo} from '@/contexts/DatabaseContext';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {getQuoteChar, quoteIdentifierIfNeeded} from './identifiers';

export type AutocompleteDriverRef = string | PluginManifest | DriverCapabilities | null | undefined;

export interface CompletionRange {
    startLineNumber: number;
    endLineNumber: number;
    startColumn: number;
    endColumn: number;
}

export interface QualifiedDotMatch {
    schema: string;
    table: string;
    partialColumn: string;
}

export interface SchemaTablesSourceEntry {
    tables?: readonly TableInfo[];
    isLoaded?: boolean;
    isLoading?: boolean;
}

/**
 * Maximum number of schemas prefetched in the background for a connection.
 * Prevents flooding huge multi-tenant clusters (e.g. 200+ schemas) while
 * fully covering typical multi-schema workspaces; remaining schemas still
 * load on demand when typed as `schema.`.
 */
export const MAX_PREFETCH_SCHEMAS = 30;

/** Bound concurrent `get_tables` RPCs during background schema prefetching. */
export const MAX_SCHEMA_PREFETCH_CONCURRENCY = 4;

const IDENTIFIER_SEGMENT =
    '"(?:[^"]|"")*"|`(?:[^`]|``)*`|\\[(?:[^\\]]|\\]\\])*\\]|[a-zA-Z_$][a-zA-Z0-9_$]*';
const QUALIFIED_DOT_PATTERN = new RegExp(
    `(?:^|[^a-zA-Z0-9_$"\\\`\\]])(${IDENTIFIER_SEGMENT})\\.(${IDENTIFIER_SEGMENT})\\.([a-zA-Z0-9_]*)$`,
);

/**
 * Returns true for internal database catalog/temp schemas that should not be
 * eagerly prefetched unless the user explicitly selected them.
 */
export function isSystemSchema(schema: string): boolean {
    const lower = schema.toLowerCase();
    return (
        lower === 'pg_catalog' ||
        lower === 'information_schema' ||
        lower === 'pg_toast' ||
        lower.startsWith('pg_temp_') ||
        lower.startsWith('pg_toast_temp_')
    );
}

/**
 * Returns the deduplicated list of schema names ordered by relevance:
 * active schema first, then selected schemas, then remaining known schemas,
 * then any extra schema keys present in `schemaDataMap`.
 */
export function collectAutocompleteSchemas({
    activeSchema,
    selectedSchemas = [],
    schemas = [],
    schemaDataMap,
}: {
    activeSchema?: string | null;
    selectedSchemas?: readonly string[];
    schemas?: readonly string[];
    schemaDataMap?: Readonly<Record<string, SchemaTablesSourceEntry>>;
}): string[] {
    const seen = new Set<string>();
    const ordered: string[] = [];

    const add = (value: string | null | undefined) => {
        if (!value) return;
        const lower = value.toLowerCase();
        if (seen.has(lower)) return;
        seen.add(lower);
        ordered.push(value);
    };

    add(activeSchema);
    for (const s of selectedSchemas) add(s);
    for (const s of schemas) add(s);
    if (schemaDataMap) {
        for (const s of Object.keys(schemaDataMap)) add(s);
    }

    return ordered;
}

/**
 * Picks unloaded, uncached schemas to prefetch in the background, prioritizing
 * the active and selected schemas and skipping system schemas unless
 * explicitly selected.
 */
export function selectSchemasToPrefetch({
    activeSchema,
    selectedSchemas = [],
    schemas = [],
    schemaDataMap,
    isSchemaCached,
    maxSchemas = MAX_PREFETCH_SCHEMAS,
}: {
    activeSchema?: string | null;
    selectedSchemas?: readonly string[];
    schemas?: readonly string[];
    schemaDataMap?: Readonly<Record<string, SchemaTablesSourceEntry>>;
    isSchemaCached: (schema: string) => boolean;
    maxSchemas?: number;
}): string[] {
    if (maxSchemas <= 0) return [];

    const seen = new Set<string>();
    const prioritized: string[] = [];

    const consider = (value: string | null | undefined, allowSystem: boolean) => {
        if (!value) return;
        const lower = value.toLowerCase();
        if (seen.has(lower)) return;
        if (!allowSystem && isSystemSchema(value)) return;
        seen.add(lower);
        prioritized.push(value);
    };

    consider(activeSchema, true);
    for (const s of selectedSchemas) consider(s, true);
    for (const s of schemas) consider(s, false);

    const pending = prioritized.filter((schema) => {
        const entry = schemaDataMap?.[schema];
        if (entry?.isLoaded || entry?.isLoading) return false;
        return !isSchemaCached(schema);
    });

    return pending.slice(0, maxSchemas);
}

/**
 * Merges tables from all loaded/cached schemas into a single flat list while
 * keeping active-schema tables first and tagging every table with its schema.
 */
export function collectCrossSchemaTables({
    activeSchema,
    orderedSchemas,
    schemaDataMap,
    fallbackActiveTables = [],
    getCachedTables,
}: {
    activeSchema?: string | null;
    orderedSchemas: readonly string[];
    schemaDataMap?: Readonly<Record<string, SchemaTablesSourceEntry>>;
    fallbackActiveTables?: readonly TableInfo[];
    getCachedTables?: (schema: string) => readonly TableInfo[] | null;
}): TableInfo[] {
    const merged: TableInfo[] = [];
    const seen = new Set<string>();

    const appendTables = (list: readonly TableInfo[], fallbackSchema?: string | null) => {
        for (const table of list) {
            const effectiveSchema = table.schema ?? fallbackSchema ?? undefined;
            const key = `${effectiveSchema?.toLowerCase() ?? ''}\0${table.name}`;
            if (seen.has(key)) continue;
            seen.add(key);
            merged.push(
                effectiveSchema && table.schema !== effectiveSchema
                    ? {...table, schema: effectiveSchema}
                    : table,
            );
        }
    };

    if (orderedSchemas.length === 0) {
        appendTables(fallbackActiveTables, activeSchema);
        return merged;
    }

    for (const schemaName of orderedSchemas) {
        const entry = schemaDataMap?.[schemaName];
        if (entry?.tables && entry.tables.length > 0) {
            appendTables(entry.tables, schemaName);
            continue;
        }
        if (entry?.isLoaded) {
            appendTables(entry.tables ?? [], schemaName);
            continue;
        }
        const isActive =
            Boolean(activeSchema) && schemaName.toLowerCase() === activeSchema!.toLowerCase();
        if (isActive && fallbackActiveTables.length > 0) {
            appendTables(fallbackActiveTables, schemaName);
            continue;
        }
        const cached = getCachedTables?.(schemaName);
        if (cached && cached.length > 0) {
            appendTables(cached, schemaName);
        }
    }

    return merged;
}

/**
 * Resolves a parsed table reference against known tables.
 * Explicit `schema.table` prefers exact-case matches in that schema; an
 * unqualified `table` prefers the active `defaultSchema` when present before
 * falling back to matches across other schemas.
 */
export function resolveTableInScope(
    tables: readonly TableInfo[],
    name: string,
    refSchema?: string,
    defaultSchema?: string | null,
): TableInfo[] {
    const nameLower = name.toLowerCase();

    if (refSchema) {
        const schemaLower = refSchema.toLowerCase();
        const named = tables.filter(
            (t) => t.name.toLowerCase() === nameLower && t.schema?.toLowerCase() === schemaLower,
        );
        if (named.length === 0) return [{name, schema: refSchema}];
        const exactName = named.filter((t) => t.name === name);
        const byName = exactName.length > 0 ? exactName : named;
        const exactSchema = byName.filter((t) => t.schema === refSchema);
        return [exactSchema[0] ?? byName[0]];
    }

    const named = tables.filter((t) => t.name.toLowerCase() === nameLower);
    if (named.length === 0) return [{name}];
    const exactName = named.filter((t) => t.name === name);
    const candidates = exactName.length > 0 ? exactName : named;

    if (defaultSchema) {
        const defaultLower = defaultSchema.toLowerCase();
        const inDefault = candidates.filter(
            (t) => !t.schema || t.schema.toLowerCase() === defaultLower,
        );
        if (inDefault.length > 0) return inDefault;
    }

    return candidates;
}

function unquoteSegment(segment: string): string {
    if (segment.startsWith('"') && segment.endsWith('"')) {
        return segment.slice(1, -1).replace(/""/g, '"');
    }
    if (segment.startsWith('`') && segment.endsWith('`')) {
        return segment.slice(1, -1).replace(/``/g, '`');
    }
    if (segment.startsWith('[') && segment.endsWith(']')) {
        return segment.slice(1, -1).replace(/\]\]/g, ']');
    }
    return segment;
}

/**
 * Matches a trailing `schema.table.partialCol` expression, supporting quoted
 * (`"my-schema"."Order Items".`), backticked, bracketed, and unquoted names.
 */
export function matchQualifiedDot(text: string): QualifiedDotMatch | null {
    const match = QUALIFIED_DOT_PATTERN.exec(text);
    if (!match) return null;
    return {
        schema: unquoteSegment(match[1]),
        table: unquoteSegment(match[2]),
        partialColumn: match[3] ?? '',
    };
}

/**
 * Builds the `insertText`, `filterText`, and replacement `range` for a
 * schema-qualified table reference (`schema.table`), quoting each identifier
 * independently when the dialect requires it and swallowing any opened quote
 * or hyphenated lead-in at the cursor.
 */
export function buildQualifiedTableInsert(
    schemaName: string,
    tableName: string,
    driver: AutocompleteDriverRef,
    baseRange: CompletionRange,
    textUntilPosition: string,
    openQuoteColumn: number | null,
    charAt: (column: number) => string,
): {
    insertText: string;
    filterText: string;
    range: CompletionRange;
} {
    const quoteChar = getQuoteChar(driver);
    const closingQuote = quoteChar === '[' ? ']' : quoteChar;
    const quotedSchema = quoteIdentifierIfNeeded(schemaName, driver);
    const quotedTable = quoteIdentifierIfNeeded(tableName, driver);
    const insertText = `${quotedSchema}.${quotedTable}`;
    const filterTextBase = `${schemaName}.${tableName}`;

    if (openQuoteColumn !== null && openQuoteColumn < baseRange.startColumn) {
        const swallowsClosing = charAt(baseRange.endColumn) === closingQuote;
        return {
            insertText,
            // Range starts at the opening quote, so filterText must share the
            // same leading quote character for Monaco to keep the item visible.
            filterText: `${quoteChar}${filterTextBase}`,
            range: {
                ...baseRange,
                startColumn: openQuoteColumn,
                endColumn: swallowsClosing ? baseRange.endColumn + 1 : baseRange.endColumn,
            },
        };
    }

    const leadIn =
        textUntilPosition.slice(0, baseRange.startColumn - 1).match(/[\w$-]+$/)?.[0] ?? '';
    const typed = textUntilPosition.slice(baseRange.startColumn - 1);
    const combinedLower = (leadIn + typed).toLowerCase();
    const swallowsLeadIn =
        leadIn !== '' &&
        (schemaName.toLowerCase().startsWith(combinedLower) ||
            filterTextBase.toLowerCase().startsWith(combinedLower) ||
            tableName.toLowerCase().startsWith(combinedLower));

    return {
        insertText,
        filterText: filterTextBase,
        range: swallowsLeadIn
            ? {...baseRange, startColumn: baseRange.startColumn - leadIn.length}
            : baseRange,
    };
}
