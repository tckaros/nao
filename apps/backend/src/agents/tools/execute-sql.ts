import { sqlIncludesFilterTemplate, stripSqlFilterBlocks, validateSqlFilterTemplate } from '@nao/shared/sql-template';
import type { executeSql } from '@nao/shared/tools';
import { executeSql as schemas, LOCAL_DATABASE_ID } from '@nao/shared/tools';

import { ExecuteSqlOutput, renderToModelOutput } from '../../components/tool-outputs';
import { env } from '../../env';
import {
	EXECUTE_SEMANTIC_QUERY_TOOL_NAME,
	getExecuteSqlPartByQueryIdInChat,
	updateExecuteSqlPart,
} from '../../queries/execute-sql.queries';
import { resolveExcludedColumnEnforcement } from '../../services/excluded-columns.service';
import { runQueryOnLocalFiles } from '../../services/local-query.service';
import { isWarehouseSqlEnabled, type SemanticQuery } from '../../services/semantic-layer.service';
import { executeWarehouseSql } from '../../services/warehouse-sql.service';
import type { QueryResult, ToolContext } from '../../types/tools';
import {
	containsBlockedPassthroughCall,
	detectQueryRowLimit,
	findAmbiguousSqlSyntax,
	isReadOnlySqlQuery,
} from '../../utils/sql-filter';
import { normalizeFormattedNumber } from '../../utils/test-data-comparison';
import { createTool } from '../../utils/tools';
import { queryAppDb } from './query-app-db';

type SameTurnQueryOptions = {
	queryId?: `query_${string}`;
	/** The SQL as written by the model, kept so same-turn story validation can read it before the part is persisted. */
	sqlQuery: string;
};

const MAX_COMPARED_ROWS = 10_000;
const MAX_REPORTED_ROWS = 3;

type ExecuteQueryOptions = {
	/** The metric query the semantic layer compiled this SQL from: it may reach the warehouse even when hand-written SQL may not. */
	semanticQuery?: SemanticQuery;
};

export async function executeQuery(
	{ sql_query, database_id, query_id, save_to }: executeSql.Input,
	context: ToolContext,
	options: ExecuteQueryOptions = {},
): Promise<executeSql.Output> {
	if (!options.semanticQuery) {
		assertWarehouseSqlAllowed(database_id, context);
	}
	const templateWarnings = env.BETA_STORY_FILTERS_ENABLED ? validateSqlFilterTemplate(sql_query) : [];
	const effectiveSql = stripSqlFilterBlocks(sql_query);
	if (templateWarnings.length > 0 && sqlIncludesFilterTemplate(effectiveSql)) {
		throw new Error(`Invalid story filter SQL template: ${templateWarnings.join(' ')}`);
	}
	const ambiguity = findAmbiguousSqlSyntax(effectiveSql);
	if (ambiguity) {
		throw new Error(ambiguity);
	}
	if (containsBlockedPassthroughCall(effectiveSql)) {
		throw new Error(
			'Query calls a catalog/server-passthrough function (e.g. postgres_query, mysql_query, sqlite_query) — ' +
				"blocked regardless of write permissions, since these open a connection to another server rather than write to this database's data.",
		);
	}
	const writePermEnabled = context.agentSettings?.sql?.dangerouslyWritePermEnabled ?? false;
	if (!writePermEnabled && !(await isReadOnlySqlQuery(effectiveSql))) {
		throw new Error(
			'Write SQL operations are disabled. Only SELECT queries are allowed. Enable "Dangerous write permissions" in the admin panel to allow INSERT, UPDATE, DELETE and DDL queries.',
		);
	}

	if (save_to && context.adminMode) {
		throw new Error('save_to is unavailable in admin mode. Run the query without save_to.');
	}

	if (save_to && database_id !== LOCAL_DATABASE_ID) {
		throw new Error(
			`save_to only works with the "${LOCAL_DATABASE_ID}" database. To keep a warehouse result, re-run it against ${LOCAL_DATABASE_ID} as "SELECT * FROM <query_id>".`,
		);
	}

	if (context.adminMode) {
		return withTemplateWarnings(
			await executeAppDbQuery(effectiveSql, context, { queryId: query_id, sqlQuery: sql_query }),
			templateWarnings,
		);
	}

	if (database_id === LOCAL_DATABASE_ID) {
		return withTemplateWarnings(
			await executeLocalQuery(effectiveSql, context, { queryId: query_id, sqlQuery: sql_query, saveTo: save_to }),
			templateWarnings,
		);
	}

	const enforceExcludedColumns = await resolveExcludedColumnEnforcement(context.projectId, context.agentSettings);
	const data = await executeWarehouseSql(effectiveSql, {
		projectFolder: context.projectFolder,
		databaseId: database_id,
		envVars: context.envVars,
		warehouseAccessToken: context.warehouseAccessToken,
		enforceExcludedColumns,
		tableAccess: context.warehouseTableAccess,
		columnSecurity: context.warehouseColumnSecurity,
		rowSecurity: context.warehouseRowSecurity ?? { enforced: false },
		queryTag: context.sqlQueryTag,
	});
	const id = query_id ?? (`query_${crypto.randomUUID().slice(0, 8)}` as const);

	context.queryResults.set(id, {
		columns: data.columns,
		data: data.data,
		sqlQuery: sql_query,
		...(database_id && { databaseId: database_id }),
		...(options.semanticQuery && { semanticQuery: options.semanticQuery }),
	});

	const appliedLimit = detectQueryRowLimit(effectiveSql);

	return withTemplateWarnings(
		{
			_version: '1',
			...data,
			id,
			...(appliedLimit !== null && { applied_limit: appliedLimit }),
		},
		templateWarnings,
	);
}

/** Files and earlier results, in nao's own DuckDB. No warehouse is involved. */
async function executeLocalQuery(
	effectiveSql: string,
	context: ToolContext,
	{ queryId, sqlQuery, saveTo }: SameTurnQueryOptions & { saveTo?: executeSql.SaveTo },
): Promise<executeSql.Output> {
	const {
		result: { columns, data },
		savedFile,
	} = await runQueryOnLocalFiles(effectiveSql, context, saveTo);
	const id = queryId ?? (`query_${crypto.randomUUID().slice(0, 8)}` as const);
	context.queryResults.set(id, { columns, data, sqlQuery, databaseId: LOCAL_DATABASE_ID });
	const appliedLimit = detectQueryRowLimit(effectiveSql);

	return {
		_version: '1',
		data,
		row_count: data.length,
		columns,
		id,
		dialect: 'duckdb',
		...(appliedLimit !== null && { applied_limit: appliedLimit }),
		...(savedFile && { saved_file: savedFile }),
	};
}

async function executeAppDbQuery(
	effectiveSql: string,
	context: ToolContext,
	{ queryId, sqlQuery }: SameTurnQueryOptions,
): Promise<executeSql.Output> {
	const { columns, rows } = await queryAppDb(context.projectId, effectiveSql);
	const id = queryId ?? (`query_${crypto.randomUUID().slice(0, 8)}` as const);
	context.queryResults.set(id, { columns, data: rows, sqlQuery });
	const appliedLimit = detectQueryRowLimit(effectiveSql);
	return {
		_version: '1',
		data: rows,
		row_count: rows.length,
		columns,
		id,
		...(appliedLimit !== null && { applied_limit: appliedLimit }),
	};
}

function withTemplateWarnings(output: executeSql.Output, templateWarnings: string[]): executeSql.Output {
	if (templateWarnings.length === 0) {
		return output;
	}
	return { ...output, template_warnings: templateWarnings };
}

async function updateExistingQuery(
	input: executeSql.Input & { query_id: `query_${string}` },
	context: ToolContext,
): Promise<executeSql.Output> {
	const existing = await getExecuteSqlPartByQueryIdInChat(context.chatId, input.query_id);
	if (!existing) {
		return updateSameTurnQuery(input, context);
	}
	if (existing.toolName === EXECUTE_SEMANTIC_QUERY_TOOL_NAME) {
		throw semanticQueryNotEditableError(input.query_id);
	}

	const saveTo = input.save_to ?? existing.toolInput.save_to;
	const nextInput: executeSql.Input = {
		sql_query: input.sql_query,
		database_id: input.database_id ?? existing.toolInput.database_id,
		name: input.name ?? existing.toolInput.name,
		...(saveTo && { save_to: saveTo }),
	};

	const output = await executeQuery({ ...nextInput, query_id: input.query_id }, context);
	const previous = { columns: existing.toolOutput.columns, data: existing.toolOutput.data };
	const comparedOutput = withChangeFromPrevious(output, previous, existing.toolOutput.row_count);
	await updateExecuteSqlPart(existing.toolCallId, nextInput, comparedOutput);
	return comparedOutput;
}

/**
 * A query created earlier in the current turn is not persisted yet: it only lives in
 * the in-memory results. Re-running it under the same id is enough, the new part is
 * saved with the rest of the turn and wins over the older one as the latest.
 */
async function updateSameTurnQuery(
	input: executeSql.Input & { query_id: `query_${string}` },
	context: ToolContext,
): Promise<executeSql.Output> {
	const sameTurnResult = context.queryResults.get(input.query_id);
	if (!sameTurnResult) {
		throw new Error(
			`Query ${input.query_id} not found in this chat. Use execute_sql without query_id to create a new query.`,
		);
	}
	if (sameTurnResult.semanticQuery) {
		throw semanticQueryNotEditableError(input.query_id);
	}
	const output = await executeQuery(input, context);
	return withChangeFromPrevious(output, sameTurnResult, sameTurnResult.data.length);
}

/**
 * Compares a re-run with the result it replaces, exactly: rows are matched as a multiset, so their
 * order does not matter, and formatted numbers are parsed. Reordering, renaming or translating
 * columns keeps the values unchanged. Large results are not compared.
 */
function withChangeFromPrevious(
	output: executeSql.Output,
	previous: Pick<QueryResult, 'columns' | 'data'>,
	previousRowCount: number,
): executeSql.Output {
	if (Math.max(previous.data.length, output.data.length) > MAX_COMPARED_ROWS) {
		return output;
	}
	if (previous.columns.length !== output.columns.length) {
		return {
			...output,
			change_from_previous: { values_unchanged: false, details: describeColumnChanges(previous.columns, output) },
		};
	}
	const previousRows = previous.data.map((row) => toRowText(row, previous.columns));
	const currentRows = alignColumns(output, previous.columns).map((row) => toRowText(row, previous.columns));
	const details = [
		...(previousRowCount === output.row_count ? [] : [`rows: ${previousRowCount} → ${output.row_count}`]),
		...listRows('before', subtractRows(previousRows, currentRows)),
		...listRows('after', subtractRows(currentRows, previousRows)),
	];
	return { ...output, change_from_previous: { values_unchanged: details.length === 0, details } };
}

function describeColumnChanges(previousColumns: string[], output: executeSql.Output): string[] {
	const removed = previousColumns.filter((column) => !output.columns.includes(column));
	const added = output.columns.filter((column) => !previousColumns.includes(column));
	return [
		...(removed.length > 0 ? [`columns removed: ${removed.join(', ')}`] : []),
		...(added.length > 0 ? [`columns added: ${added.join(', ')}`] : []),
	];
}

/** Matches columns by name when the re-run kept their names, by position when it renamed them. */
function alignColumns(output: executeSql.Output, previousColumns: string[]): Record<string, unknown>[] {
	if (output.columns.every((column) => previousColumns.includes(column))) {
		return output.data;
	}
	return output.data.map((row) =>
		Object.fromEntries(output.columns.map((column, index) => [previousColumns[index], row[column]])),
	);
}

function toRowText(row: Record<string, unknown>, columns: string[]): string {
	return JSON.stringify(columns.map((column) => toComparableCell(row[column])));
}

function toComparableCell(value: unknown): unknown {
	return typeof value === 'bigint' ? value.toString() : normalizeFormattedNumber(value);
}

/** The rows of `rows` left once each row of `others` has cancelled one identical row. */
function subtractRows(rows: string[], others: string[]): string[] {
	const unmatched = new Map<string, number>();
	for (const row of others) {
		unmatched.set(row, (unmatched.get(row) ?? 0) + 1);
	}
	return rows.filter((row) => {
		const count = unmatched.get(row) ?? 0;
		unmatched.set(row, count - 1);
		return count <= 0;
	});
}

function listRows(label: string, rows: string[]): string[] {
	if (rows.length === 0) {
		return [];
	}
	const examples = rows.slice(0, MAX_REPORTED_ROWS).join(', ');
	const remaining = rows.length - MAX_REPORTED_ROWS;
	return [`${label}: ${examples}${remaining > 0 ? ` and ${remaining} more` : ''}`];
}

function semanticQueryNotEditableError(queryId: string): Error {
	return new Error(
		`Query ${queryId} is a semantic query and cannot be edited as SQL. Call execute_semantic_query again with the adjusted metrics, group_by or where.`,
	);
}

/** Semantics-only mode: the warehouse is reached through the layer, raw SQL stays for the local database. */
function assertWarehouseSqlAllowed(databaseId: string | undefined, context: ToolContext): void {
	if (context.adminMode || isWarehouseSqlEnabled(context.semanticLayerMode) || databaseId === LOCAL_DATABASE_ID) {
		return;
	}
	throw new Error(
		`Raw SQL on the warehouse is disabled in this project: query metrics with execute_semantic_query. execute_sql only accepts database_id "${LOCAL_DATABASE_ID}", to reshape earlier results (SELECT * FROM <query_id>) or read files.`,
	);
}

const LOCAL_ONLY_DESCRIPTION = [
	`Run DuckDB SQL in nao's local database ("${LOCAL_DATABASE_ID}", the only accepted database_id): the warehouse is only reachable through execute_semantic_query in this project.`,
	'Every earlier query result, including semantic ones, is a table named after its query id (the "Query ID" line of its tool output, e.g. query_ab12cd34), so post-process them here: joins, pivots, shares, deltas. It also reads CSV, JSON, Parquet and Excel files under /home and the project folder by their path; remote URLs are not readable.',
	'To edit a previous local query in-place (keep the same query_id for charts/stories), pass query_id from an earlier execute_sql result.',
].join(' ');

function buildExecuteSqlToolDescription() {
	return [
		'Execute a SQL query against the connected database and return the results. If multiple databases are configured, specify the database_id.',
		...(env.BETA_STORY_FILTERS_ENABLED
			? [
					'Story filters may be embedded as {% filter <id> %} ... {% endfilter %} SQL template blocks, which are stripped when this tool runs in chat; the story tool describes their syntax.',
					'Placeholders outside a block are rejected; other invalid templates return template_warnings.',
				]
			: []),
		'To edit a previous query in-place (keep the same query_id for charts/stories), pass query_id from an earlier execute_sql result.',
	].join(' ');
}

const executeSqlTool = createTool<executeSql.Input, executeSql.Output>({
	description: buildExecuteSqlToolDescription(),
	inputSchema: schemas.InputSchema,
	outputSchema: schemas.OutputSchema,
	execute: async (input, context) => {
		if (input.query_id) {
			return updateExistingQuery({ ...input, query_id: input.query_id }, context);
		}
		return executeQuery(input, context);
	},
	toModelOutput: ({ output }) => renderToModelOutput(ExecuteSqlOutput({ output }), output),
});

export const localOnlyExecuteSql = { ...executeSqlTool, description: LOCAL_ONLY_DESCRIPTION };

export default executeSqlTool;
