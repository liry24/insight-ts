import { describeInsight } from './describe.ts'
import {
    historyUnavailable,
    invalidConfiguration,
    invalidQuery,
    isInsightError,
    unknownScope,
    type InsightError,
} from './errors.ts'
import { mergeQuality } from './quality.ts'
import { comparisonOf, comparisonQuery, planQuery } from './query.ts'
import { fillRows, sortRows } from './rows.ts'
import type { AdapterExecutionResult, MetricRow, NormalizedMetricQuery } from './schema.ts'
import { isRecord } from './shared.ts'
import type {
    AdapterExecution,
    ConfigValidation,
    CreateInsightOptions,
    InsightClient,
    InsightDescription,
    PluginAdapter,
    QueryEvent,
    QueryOptions,
    QueryResultData,
    QuerySource,
} from './types.ts'
import {
    configure,
    defaultScope,
    hookLists,
    providerDiagnostics,
    setupPlugins,
    validation,
    type HookLists,
    type RuntimeScope,
    type ScheduledAdapter,
} from './validate.ts'

const concurrency = 8

type Mode = QuerySource

interface Plan {
    adapter: ScheduledAdapter
    key: string
    mode: Mode
    query: NormalizedMetricQuery
}

interface Caller {
    aborted: () => void
    reject: (reason?: unknown) => void
    resolve: (value: AdapterExecutionResult) => void
    signal?: AbortSignal
}

interface Execution {
    callers: Set<Caller>
    controller?: AbortController
    count: number
    plan: Plan
}

const createPlan = (adapter: ScheduledAdapter, query: NormalizedMetricQuery, mode: Mode): Plan => ({
    adapter,
    key: `${adapter.scope}\0${adapter.id}\0${mode}\0${JSON.stringify(query)}`,
    mode,
    query,
})

const emit = <T>(hooks: readonly ((event: T) => void)[], event: T): void => {
    for (let index = 0; index < hooks.length; index += 1) hooks[index]!(event)
}

/** `auto` and `history` go to the plugin that serves the adapter; without one, `auto` runs live. */
const modeOf = (adapter: ScheduledAdapter, source: QuerySource): Mode => {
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
    const adapters = [...scopes.values()].flatMap((scope) => scope.adapters)
    const adapterLookup = new Map<PluginAdapter, ScheduledAdapter>(
        adapters.map((adapter) => [adapter, adapter]),
    )
    let hooks: HookLists = hookLists([])

    const executions = new Map<string, Execution>()
    const pending: Execution[] = []
    let pendingHead = 0
    let active = 0
    let flushQueued = false

    const finish = (
        execution: Execution,
        result: { reason: unknown } | { value: AdapterExecutionResult },
    ) => {
        if (executions.get(execution.plan.key) === execution) executions.delete(execution.plan.key)
        const callers = [...execution.callers]
        execution.callers.clear()
        for (let index = 0; index < callers.length; index += 1) {
            const caller = callers[index]!
            caller.signal?.removeEventListener('abort', caller.aborted)
            if ('reason' in result) caller.reject(result.reason)
            else caller.resolve(index === 0 ? result.value : structuredClone(result.value))
        }
    }

    const signalOf = (execution: Execution) =>
        execution.controller ? { signal: execution.controller.signal } : {}

    /** Run a Provider execution in a concurrency slot. */
    const startLive = async (execution: Execution, batchSize: number) => {
        const { adapter, query } = execution.plan
        const observed = hooks.beforeAdapter.length > 0 || hooks.afterAdapter.length > 0
        const info: AdapterExecution | undefined = observed
            ? { adapter: adapter.id, provider: adapter.provider, query, scope: adapter.scope }
            : undefined
        try {
            if (info) emit(hooks.beforeAdapter, { batchSize, execution: info })
            let value: AdapterExecutionResult
            try {
                value = executionResult(
                    await adapter.definition.execute(query, {
                        adapter: adapter.id,
                        now,
                        provider: adapter.provider,
                        scope: adapter.scope,
                        ...signalOf(execution),
                    }),
                    adapter,
                )
            } catch (error) {
                if (info)
                    emit(hooks.afterAdapter, { error, execution: info, requests: execution.count })
                throw error
            }
            if (info) {
                emit(hooks.afterAdapter, {
                    execution: info,
                    requests: execution.count,
                    result: value,
                })
            }
            finish(execution, { value })
        } catch (reason) {
            finish(execution, { reason })
        } finally {
            active -= 1
            flush()
        }
    }

    /** Run a plugin resolver. It takes no slot: the Provider executions it starts queue for one. */
    const startResolver = async (execution: Execution) => {
        const { adapter, mode, query } = execution.plan
        if (execution.callers.size === 0) return
        try {
            const value = executionResult(
                await adapter.resolver!.resolve(query, {
                    ...signalOf(execution),
                    source: mode === 'history' ? 'history' : 'auto',
                }),
                adapter,
            )
            finish(execution, { value })
        } catch (reason) {
            finish(execution, { reason })
        }
    }

    const flush = () => {
        flushQueued = false
        const ready: Execution[] = []
        while (pendingHead < pending.length && ready.length < concurrency - active) {
            const execution = pending[pendingHead++]!
            if (execution.callers.size > 0) ready.push(execution)
        }
        if (pendingHead === pending.length) {
            pending.length = 0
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
            const created: Execution = {
                callers: new Set(),
                ...(signal ? { controller: new AbortController() } : {}),
                count: 0,
                plan,
            }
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
                    if (!shared.callers.delete(caller)) return
                    reject(signal?.reason)
                    if (shared.callers.size > 0) return
                    if (executions.get(plan.key) === shared) executions.delete(plan.key)
                    shared.controller?.abort(signal?.reason)
                },
                reject,
                resolve,
                ...(signal ? { signal } : {}),
            }
            shared.callers.add(caller)
            signal?.addEventListener('abort', caller.aborted, { once: true })
        })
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

    const run = async (
        scope: RuntimeScope,
        input: unknown,
        signal: AbortSignal | undefined,
    ): Promise<QueryResultData> => {
        let event: QueryEvent | undefined
        try {
            const planned = planQuery(input, scope.owners, now)
            const { adapter, compare, include, query, source } = planned
            event = {
                adapter: adapter.id,
                ...(compare ? { compare } : {}),
                provider: adapter.provider,
                query,
                scope: scope.name,
                source,
            }
            emit(hooks.beforeQuery, event)
            signal?.throwIfAborted()
            const mode = modeOf(adapter, source)
            const [current, previous] = await Promise.all([
                schedule(createPlan(adapter, query, mode), signal),
                compare
                    ? schedule(createPlan(adapter, comparisonQuery(query, compare), mode), signal)
                    : undefined,
            ])
            let rows: readonly MetricRow[] | undefined = include.rows
                ? (current.data.rows ?? [])
                : undefined
            if (rows && planned.fillMissing !== undefined && query.grain !== undefined) {
                const filled = sortRows(
                    fillRows(rows, {
                        grain: query.grain,
                        metrics: query.metrics,
                        time: query.time,
                        timezone: query.timezone,
                        value: planned.fillMissing,
                    }),
                    planned.orderBy ?? [],
                )
                rows = planned.limit === undefined ? filled : filled.slice(0, planned.limit)
            }
            const quality = mergeQuality([current.quality, previous?.quality])
            const result: QueryResultData = {
                ...(include.aggregate && current.data.aggregate
                    ? { aggregate: current.data.aggregate }
                    : {}),
                ...(previous ? { comparison: comparisonOf(query.metrics, current, previous) } : {}),
                meta: {
                    ...current.meta,
                    ...(quality ? { quality } : {}),
                    queriedAt: now().toISOString(),
                },
                ...(rows ? { rows } : {}),
            }
            if (hooks.onWarning.length > 0) {
                for (const warning of quality?.warnings ?? []) {
                    emit(hooks.onWarning, { ...event, warning })
                }
            }
            emit(hooks.afterQuery, { ...event, result })
            return result
        } catch (error) {
            emit(hooks.onError, { ...event, error, scope: scope.name })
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

const executionResult = (
    value: AdapterExecutionResult,
    adapter: ScheduledAdapter,
): AdapterExecutionResult => {
    if (!isRecord(value) || !isRecord(value.data)) {
        throw invalidQuery(`Adapter "${adapter.id}" returned an invalid execution result`)
    }
    return value
}
