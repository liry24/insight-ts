import { checkedResult, isCheckedAdapter } from './adapter.ts'
import { describeInsight } from './describe.ts'
import {
    historyUnavailable,
    invalidConfiguration,
    isInsightError,
    unknownScope,
    type InsightError,
} from './errors.ts'
import { mergeQuality } from './quality.ts'
import { comparisonOf, comparisonQuery, planQuery } from './query.ts'
import { fillRows } from './rows.ts'
import type {
    AdapterExecutionResult,
    MetricData,
    MetricMeta,
    MetricRow,
    NormalizedMetricQuery,
    QueryQuality,
} from './schema.ts'
import { isRecord, reportUncaught } from './shared.ts'
import type {
    AdapterExecution,
    ConfigValidation,
    CreateInsightOptions,
    InsightClient,
    InsightDescription,
    PluginAdapter,
    QueryEvent,
    QueryMeta,
    QueryOptions,
    QueryResultData,
    QuerySource,
} from './types.ts'
import {
    configure,
    defaultScope,
    flattenAdapters,
    hookLists,
    providerDiagnostics,
    setupPlugins,
    validation,
    type HookLists,
    type RuntimeScope,
    type ScheduledAdapter,
} from './validate.ts'

const concurrency = 8
/** Settled slots at the head of the queue are dropped once there are this many and they fill half of it. */
const compactAfter = 64

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

interface Plan {
    adapter: ScheduledAdapter
    key: string
    mode: QuerySource
    /** The query `beforeQuery` saw, when this plan answers part of it. */
    parentQuery?: NormalizedMetricQuery
    query: NormalizedMetricQuery
}

interface Caller {
    aborted: () => void
    reject: (reason?: unknown) => void
    resolve: (value: AdapterExecutionResult) => void
    signal?: AbortSignal
}

/** One Provider or plugin run shared by every concurrent caller with the same key. */
interface Execution {
    controller?: AbortController
    count: number
    /** Callers after the first; most executions have one caller and never allocate this. */
    extraCallers?: Set<Caller> | undefined
    firstCaller?: Caller | undefined
    plan: Plan
}

/** A dedupe key: names are length-prefixed and only `where` is serialized. */
const executionKey = (
    adapter: ScheduledAdapter,
    query: NormalizedMetricQuery,
    mode: QuerySource,
) => {
    const { include, time } = query
    let key = `${adapter.scope}\0${adapter.id}\0${mode}\0${include.aggregate ? 1 : 0}${include.rows ? 1 : 0}\0${query.limit ?? ''}\0${part(query.grain ?? '')}${part(query.timezone)}${part(time.from)}${part(time.to)}`
    for (const metric of query.metrics) key += part(metric)
    key += '\0'
    for (const dimension of query.dimensions) key += part(dimension)
    key += '\0'
    if (query.orderBy) {
        for (const order of query.orderBy) key += `${order.direction}${part(order.field)}`
    }
    return query.where ? `${key}\0${JSON.stringify(query.where)}` : key
}

const part = (value: string) => `${value.length}:${value}`

const createPlan = (
    adapter: ScheduledAdapter,
    query: NormalizedMetricQuery,
    mode: QuerySource,
    parentQuery?: NormalizedMetricQuery,
): Plan => {
    const plan: Plan = { adapter, key: executionKey(adapter, query, mode), mode, query }
    if (parentQuery) plan.parentQuery = parentQuery
    return plan
}

/** Run hooks whose exception fails the operation they precede. */
const emit = <T>(hooks: readonly ((event: T) => void)[], event: T): void => {
    for (let index = 0; index < hooks.length; index += 1) hooks[index]!(event)
}

/** Run hooks that observe a settled outcome. Their exceptions never change it; they are reported. */
const notify = <T>(hooks: readonly ((event: T) => void)[], event: T): void => {
    for (let index = 0; index < hooks.length; index += 1) {
        try {
            hooks[index]!(event)
        } catch (error) {
            reportUncaught(error)
        }
    }
}

const hasCallers = (execution: Execution): boolean =>
    execution.firstCaller !== undefined || (execution.extraCallers?.size ?? 0) > 0

const removeCaller = (execution: Execution, caller: Caller): boolean => {
    if (execution.firstCaller !== caller) return execution.extraCallers?.delete(caller) ?? false
    execution.firstCaller = undefined
    return true
}

/** Copy what a caller may change, so callers sharing an execution never see each other's edits. */
const cloneResult = (result: AdapterExecutionResult): AdapterExecutionResult => {
    const { aggregate, rows } = result.data
    const data: Mutable<MetricData> = {}
    if (aggregate) data.aggregate = { ...aggregate }
    if (rows) data.rows = rows.map(cloneRow)
    const copy: AdapterExecutionResult = { data }
    if (result.meta) copy.meta = cloneMeta(result.meta)
    if (result.quality) copy.quality = cloneQuality(result.quality)
    return copy
}

const cloneRow = (row: MetricRow): MetricRow => {
    const copy: MetricRow = { metrics: { ...row.metrics } }
    if (row.dimensions) copy.dimensions = { ...row.dimensions }
    if (row.time !== undefined) copy.time = row.time
    return copy
}

const cloneMeta = (meta: MetricMeta): MetricMeta => {
    const copy: MetricMeta = { ...meta }
    if (isRecord(meta.freshness)) copy.freshness = { ...meta.freshness }
    if (isRecord(meta.temporal)) copy.temporal = { ...meta.temporal }
    return copy
}

const cloneQuality = (quality: QueryQuality): QueryQuality => {
    const copy: QueryQuality = { ...quality }
    if (quality.warnings) copy.warnings = quality.warnings.map((warning) => ({ ...warning }))
    return copy
}

/** `auto` and `history` go to the plugin that serves the adapter; without one, `auto` runs live. */
const modeOf = (adapter: ScheduledAdapter, source: QuerySource): QuerySource => {
    if (source === 'live') return 'live'
    if (adapter.resolver) return source
    if (source === 'history') {
        throw historyUnavailable(
            `No plugin answers adapter "${adapter.id}" from History; add historyPlugin or use source "auto"`,
        )
    }
    return 'live'
}

/**
 * Create a client. Structural configuration errors throw `INSIGHT_C1xxx` here; `validateConfig`
 * reports them all instead, together with missing credentials.
 */
export const createInsight = <const TOptions extends CreateInsightOptions>(
    options: TOptions,
): InsightClient<TOptions> => {
    const configured = configure(options, (error) => {
        throw error
    })
    const now = options.now ?? (() => new Date())
    const { scopes } = configured
    const adapters = flattenAdapters(scopes)
    const adapterLookup = new Map<PluginAdapter, ScheduledAdapter>(
        adapters.map((adapter) => [adapter, adapter]),
    )
    let hooks: HookLists = hookLists([])
    let hasQueryHooks = false

    const executions = new Map<string, Execution>()
    const pending: (Execution | undefined)[] = []
    let pendingHead = 0
    let active = 0
    let flushQueued = false

    /** Settle every caller. The first gets the result itself; the others get copies. */
    const finish = (
        execution: Execution,
        outcome: { reason: unknown } | { value: AdapterExecutionResult },
    ) => {
        if (executions.get(execution.plan.key) === execution) executions.delete(execution.plan.key)
        const { extraCallers, firstCaller } = execution
        execution.firstCaller = undefined
        execution.extraCallers = undefined
        let given = false
        const settle = (caller: Caller) => {
            try {
                caller.signal?.removeEventListener('abort', caller.aborted)
                if ('reason' in outcome) caller.reject(outcome.reason)
                else if (given) caller.resolve(cloneResult(outcome.value))
                else {
                    given = true
                    caller.resolve(outcome.value)
                }
            } catch (error) {
                // A caller is always settled, even when its signal or a copy fails.
                caller.reject(error)
            }
        }
        if (firstCaller) settle(firstCaller)
        if (extraCallers) for (const caller of extraCallers) settle(caller)
    }

    /** Run a Provider execution in a concurrency slot. */
    const startLive = async (execution: Execution, batchSize: number) => {
        const { adapter, parentQuery, query } = execution.plan
        let info: AdapterExecution | undefined
        if (hooks.beforeAdapter.length > 0 || hooks.afterAdapter.length > 0) {
            const described: Mutable<AdapterExecution> = {
                adapter: adapter.id,
                provider: adapter.provider,
                query,
                scope: adapter.scope,
            }
            if (parentQuery) described.parentQuery = parentQuery
            info = described
        }
        try {
            let value: AdapterExecutionResult
            try {
                // A failing `beforeAdapter` still reaches `afterAdapter`, so hooks that started
                // work, such as a span, can end it.
                if (info) emit(hooks.beforeAdapter, { batchSize, execution: info })
                const { definition } = adapter
                const output = await definition.execute(query, {
                    adapter: adapter.id,
                    now,
                    provider: adapter.provider,
                    scope: adapter.scope,
                    ...(execution.controller ? { signal: execution.controller.signal } : {}),
                })
                value = isCheckedAdapter(definition)
                    ? output
                    : checkedResult(definition, query, output, adapter.provider)
            } catch (error) {
                if (info)
                    notify(hooks.afterAdapter, {
                        error,
                        execution: info,
                        requests: execution.count,
                    })
                finish(execution, { reason: error })
                return
            }
            if (info) {
                notify(hooks.afterAdapter, {
                    execution: info,
                    requests: execution.count,
                    result: value,
                })
            }
            finish(execution, { value })
        } finally {
            active -= 1
            if (!flushQueued && pendingHead < pending.length) {
                flushQueued = true
                queueMicrotask(flush)
            }
        }
    }

    /** Run a plugin resolver. It takes no slot: the Provider executions it starts queue for one. */
    const startResolver = async (execution: Execution) => {
        const { adapter, mode, query } = execution.plan
        if (!hasCallers(execution)) return
        try {
            const value = await adapter.resolver!.resolve(query, {
                ...(execution.controller ? { signal: execution.controller.signal } : {}),
                source: mode === 'history' ? 'history' : 'auto',
            })
            finish(execution, {
                value: checkedResult(adapter.definition, query, value, adapter.provider),
            })
        } catch (reason) {
            finish(execution, { reason })
        }
    }

    const flush = () => {
        flushQueued = false
        const ready: Execution[] = []
        while (pendingHead < pending.length && ready.length < concurrency - active) {
            const execution = pending[pendingHead]
            pending[pendingHead] = undefined
            pendingHead += 1
            if (execution && hasCallers(execution)) ready.push(execution)
        }
        if (pendingHead === pending.length) {
            pending.length = 0
            pendingHead = 0
        } else if (pendingHead >= compactAfter && pendingHead * 2 >= pending.length) {
            pending.splice(0, pendingHead)
            pendingHead = 0
        }
        active += ready.length
        for (let index = 0; index < ready.length; index += 1)
            void startLive(ready[index]!, ready.length)
    }

    /** Run a plan once for every concurrent caller with the same key; aborts only when all abort. */
    const schedule = (plan: Plan, signal?: AbortSignal): Promise<AdapterExecutionResult> => {
        signal?.throwIfAborted()
        let execution = executions.get(plan.key)
        if (!execution) {
            const created: Execution = { count: 0, plan }
            if (signal) created.controller = new AbortController()
            execution = created
            executions.set(plan.key, created)
            if (plan.mode === 'live') {
                pending.push(created)
                if (!flushQueued) {
                    flushQueued = true
                    queueMicrotask(flush)
                }
            } else {
                queueMicrotask(() => void startResolver(created))
            }
        }
        execution.count += 1
        const shared = execution
        return new Promise((resolve, reject) => {
            const caller: Caller = {
                aborted: () => {
                    if (!removeCaller(shared, caller)) return
                    reject(signal?.reason)
                    if (hasCallers(shared)) return
                    if (executions.get(plan.key) === shared) executions.delete(plan.key)
                    shared.controller?.abort(signal?.reason)
                },
                reject,
                resolve,
            }
            if (signal) caller.signal = signal
            if (shared.firstCaller === undefined && shared.extraCallers === undefined) {
                shared.firstCaller = caller
            } else {
                ;(shared.extraCallers ??= new Set()).add(caller)
            }
            signal?.addEventListener('abort', caller.aborted, { once: true })
        })
    }

    /** Run both periods of a comparison; when one fails, the other is cancelled. */
    const scheduleBoth = async (
        current: Plan,
        previous: Plan,
        signal: AbortSignal | undefined,
    ): Promise<[AdapterExecutionResult, AdapterExecutionResult]> => {
        const controller = new AbortController()
        const forward = () => controller.abort(signal?.reason)
        signal?.addEventListener('abort', forward, { once: true })
        try {
            return await Promise.all([
                schedule(current, controller.signal),
                schedule(previous, controller.signal),
            ])
        } catch (error) {
            controller.abort(error)
            throw error
        } finally {
            signal?.removeEventListener('abort', forward)
        }
    }

    const plugins = setupPlugins(configured.plugins, {
        adapters,
        execute: (adapter, query, execution = {}) => {
            // Plugins may run only the adapters Core gave them.
            const scheduled = adapterLookup.get(adapter)
            if (!scheduled) throw invalidConfiguration('A plugin requested an unknown adapter')
            return schedule(createPlan(scheduled, query, 'live'), execution.signal)
        },
        lookup: adapterLookup,
        now,
    })
    hooks = hookLists([...plugins.map(({ setup }) => setup.hooks), options.hooks])
    hasQueryHooks =
        hooks.beforeQuery.length > 0 ||
        hooks.afterQuery.length > 0 ||
        hooks.onError.length > 0 ||
        hooks.onWarning.length > 0

    const run = async (
        scope: RuntimeScope,
        input: unknown,
        signal: AbortSignal | undefined,
    ): Promise<QueryResultData> => {
        let event: QueryEvent | undefined
        try {
            const planned = planQuery(input, scope.owners, now)
            const { adapter, compare, include, query, source } = planned
            if (hasQueryHooks) {
                const created: Mutable<QueryEvent> = {
                    adapter: adapter.id,
                    provider: adapter.provider,
                    query,
                    scope: scope.name,
                    source,
                }
                if (compare) created.compare = compare
                event = created
                emit(hooks.beforeQuery, event)
            }
            signal?.throwIfAborted()
            const mode = modeOf(adapter, source)
            const plan = createPlan(adapter, query, mode)
            let current: AdapterExecutionResult
            let previous: AdapterExecutionResult | undefined
            if (compare) {
                ;[current, previous] = await scheduleBoth(
                    plan,
                    createPlan(adapter, comparisonQuery(query, compare), mode, query),
                    signal,
                )
            } else {
                current = await schedule(plan, signal)
            }
            const { data } = current
            const meta: Mutable<QueryMeta> = {
                ...(current.meta ? cloneMeta(current.meta) : {}),
                queriedAt: now().toISOString(),
            }
            const result: Mutable<QueryResultData> = { meta }
            if (include.aggregate && data.aggregate) result.aggregate = data.aggregate
            if (previous) result.comparison = comparisonOf(query.metrics, current, previous)
            let truncated = false
            if (include.rows) {
                result.rows = data.rows ?? []
                if (planned.fillMissing !== undefined && query.grain !== undefined) {
                    const filled = fillRows(result.rows, {
                        grain: query.grain,
                        limit: planned.limit,
                        metrics: query.metrics,
                        order: planned.orderBy ?? [],
                        time: query.time,
                        timezone: query.timezone,
                        value: planned.fillMissing,
                    })
                    result.rows = filled.rows
                    truncated = filled.truncated
                }
            }
            let quality = mergeQuality(
                previous ? [current.quality, previous.quality] : [current.quality],
            )
            // The limit dropped filled rows, so the result does not hold every bucket.
            if (truncated) quality = { ...quality, partial: true }
            if (quality) meta.quality = quality
            if (event) {
                if (hooks.onWarning.length > 0) {
                    for (const warning of quality?.warnings ?? []) {
                        notify(hooks.onWarning, { ...event, warning })
                    }
                }
                notify(hooks.afterQuery, { ...event, result })
            }
            return result
        } catch (error) {
            if (hasQueryHooks) notify(hooks.onError, { ...event, error, scope: scope.name })
            throw error
        }
    }

    const scopeClient = (scope: RuntimeScope) => {
        const query = async (input: unknown, execution: QueryOptions = {}) => {
            const settle = run(scope, input, execution.signal)
            if (execution.throw !== false) return settle
            try {
                const { meta, ...data } = await settle
                return { data, meta, ok: true }
            } catch (error) {
                // Aborts and unexpected exceptions, such as a bug in an adapter, still reject.
                if (!isInsightError(error)) throw error
                return { error, ok: false }
            }
        }
        return Object.freeze({ defineQuery: <T>(input: T): T => input, query })
    }

    const clients = new Map([...scopes.values()].map((scope) => [scope.name, scopeClient(scope)]))
    const client: Record<string, unknown> = options.scopes
        ? { scopes: scopeDirectory(clients) }
        : { ...clients.get(defaultScope)! }
    client.describe = (): InsightDescription => describeInsight(scopes, plugins)
    client.validateConfig = (): ConfigValidation => {
        const diagnostics: InsightError[] = []
        providerDiagnostics(scopes, (error) => diagnostics.push(error))
        return validation(diagnostics)
    }
    for (const { plugin, setup } of plugins) {
        if (setup.controller !== undefined) client[plugin.name] = setup.controller
    }

    // Configuration validation and generated methods preserve the erased generic contract.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return Object.freeze(client) as unknown as InsightClient<TOptions>
}

/** `insight.scopes`: configured Scopes by name. Reading an unknown name fails with a typed error. */
const scopeDirectory = (clients: ReadonlyMap<string, object>): object =>
    new Proxy(Object.freeze(Object.assign(Object.create(null), Object.fromEntries(clients))), {
        get(target: Record<PropertyKey, unknown>, name) {
            if (typeof name === 'symbol' || Object.hasOwn(target, name)) return target[name]
            // Promise resolution and serialization probe these; they are not Scope lookups.
            if (name === 'then' || name === 'toJSON') return undefined
            throw unknownScope(name, [...clients.keys()])
        },
    })
