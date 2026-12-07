import { compiledDimensionsOf, isMetricAdapter } from './adapter.ts'
import {
    historyUnavailable,
    invalidConfiguration,
    invalidQuery,
    isInsightError,
    metricCollision,
    unknownScope,
    type InsightError,
} from './errors.ts'
import { mergeQuality } from './quality.ts'
import { comparisonOf, comparisonQuery, planQuery } from './query.ts'
import { fillRows, sortRows } from './rows.ts'
import type {
    AdapterExecutionResult,
    MetricRow,
    NormalizedMetricQuery,
    ProviderDefinition,
} from './schema.ts'
import { isRecord } from './shared.ts'
import type {
    AdapterDescription,
    AdapterExecution,
    ConfigValidation,
    CreateInsightOptions,
    InsightClient,
    InsightDescription,
    InsightHooks,
    InsightPlugin,
    PluginAdapter,
    PluginContext,
    PluginSetup,
    QueryEvent,
    QueryOptions,
    QueryResolver,
    QueryResultData,
    QuerySource,
} from './types.ts'

const concurrency = 8
const defaultScope = 'default'
const identifier = /^[a-z][A-Za-z0-9]*$/
const providerIdentifier = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
/** Client properties a plugin controller cannot take. */
const reservedNames: ReadonlySet<string> = new Set([
    'defineQuery',
    'describe',
    'query',
    'scopes',
    'then',
    'toJSON',
    'validateConfig',
])

type Mode = QuerySource
type Report = (error: InsightError) => void

interface ScheduledAdapter extends PluginAdapter {
    readonly providerDefinition: ProviderDefinition
    /** The plugin that answers `auto` and `history` queries, and its name. */
    resolver?: { readonly plugin: string; readonly resolve: QueryResolver }
}

interface RuntimeScope {
    adapters: ScheduledAdapter[]
    name: string
    /** The adapter serving each Metric. Metric names are unique within a Scope. */
    owners: Map<string, ScheduledAdapter>
    providers: readonly ProviderDefinition[]
}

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

interface Configured {
    plugins: InsightPlugin[]
    scopes: Map<string, RuntimeScope>
}

interface ActivePlugin {
    plugin: InsightPlugin
    setup: PluginSetup
}

type HookLists = {
    readonly [K in keyof InsightHooks]-?: NonNullable<InsightHooks[K]>[]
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

/**
 * Check a configuration without creating a client or performing I/O. It reports every structural
 * problem `createInsight` would throw, every plugin setup failure, and each Provider's `validate()`
 * diagnostics, such as missing credentials.
 */
export const validateConfig = (options: CreateInsightOptions): ConfigValidation => {
    const diagnostics: InsightError[] = []
    const report: Report = (error) => diagnostics.push(error)
    const configured = configure(options, report)
    if (diagnostics.length === 0) {
        const adapters = [...configured.scopes.values()].flatMap((scope) => scope.adapters)
        const lookup = new Map<PluginAdapter, ScheduledAdapter>(
            adapters.map((item) => [item, item]),
        )
        for (const plugin of configured.plugins) {
            try {
                const [active] = setupPlugins([plugin], {
                    adapters,
                    execute: () =>
                        Promise.reject(invalidConfiguration('Plugins cannot query during setup')),
                    lookup,
                    now: options.now ?? (() => new Date()),
                })
                hookLists([active?.setup.hooks])
            } catch (error) {
                if (!isInsightError(error)) throw error
                report(error)
            }
        }
        try {
            hookLists([options.hooks])
        } catch (error) {
            if (!isInsightError(error)) throw error
            report(error)
        }
    }
    providerDiagnostics(configured.scopes, report)
    return validation(diagnostics)
}

const validation = (diagnostics: readonly InsightError[]): ConfigValidation =>
    diagnostics.length === 0 ? { ok: true } : { diagnostics, ok: false }

/** Collect each Provider's own configuration diagnostics, once per Provider object. */
const providerDiagnostics = (scopes: ReadonlyMap<string, RuntimeScope>, report: Report): void => {
    const seen = new Set<ProviderDefinition>()
    for (const scope of scopes.values()) {
        for (const provider of scope.providers) {
            if (seen.has(provider) || typeof provider.validate !== 'function') continue
            seen.add(provider)
            let diagnostics: unknown
            try {
                diagnostics = provider.validate()
            } catch (error) {
                if (!isInsightError(error)) throw error
                report(error)
                continue
            }
            if (!Array.isArray(diagnostics) || !diagnostics.every(isInsightError)) {
                report(
                    invalidConfiguration(
                        `Provider "${provider.id}" validate() must return Insight diagnostics`,
                    ),
                )
                continue
            }
            for (const diagnostic of diagnostics) report(diagnostic)
        }
    }
}

const setupPlugins = (
    plugins: readonly InsightPlugin[],
    context: Omit<PluginContext, 'serve'> & {
        readonly lookup: ReadonlyMap<PluginAdapter, ScheduledAdapter>
    },
): ActivePlugin[] => {
    const activePlugins: ActivePlugin[] = []
    const claimed = new Map<ScheduledAdapter, QueryResolver>()
    for (const plugin of plugins) {
        let open = true
        const setup: unknown = plugin.setup(
            Object.freeze({
                adapters: context.adapters,
                execute: context.execute,
                now: context.now,
                serve(adapter: PluginAdapter, resolve: QueryResolver) {
                    if (!open) throw invalidConfiguration('serve is available only during setup')
                    const scheduled = context.lookup.get(adapter)
                    if (!scheduled || typeof resolve !== 'function') {
                        throw invalidConfiguration(
                            `Plugin "${plugin.name}" served an unknown adapter`,
                        )
                    }
                    if (scheduled.resolver || claimed.has(scheduled)) {
                        throw invalidConfiguration(
                            `Adapter "${scheduled.id}" is already served by plugin "${scheduled.resolver?.plugin ?? plugin.name}"`,
                        )
                    }
                    claimed.set(scheduled, resolve)
                    scheduled.resolver = { plugin: plugin.name, resolve }
                },
            }),
        )
        open = false
        if (!isPluginSetup(setup)) {
            throw invalidConfiguration(
                `Plugin "${plugin.name}" setup must return { controller?, describe?, hooks? }`,
            )
        }
        activePlugins.push({ plugin, setup })
    }
    return activePlugins
}

const isPluginSetup = (value: unknown): value is PluginSetup =>
    isRecord(value) &&
    (value.describe === undefined || typeof value.describe === 'function') &&
    (value.hooks === undefined || isRecord(value.hooks))

const hookNames = [
    'afterAdapter',
    'afterQuery',
    'beforeAdapter',
    'beforeQuery',
    'onError',
    'onWarning',
] as const satisfies readonly (keyof InsightHooks)[]

const hookLists = (sources: readonly (InsightHooks | undefined)[]): HookLists => {
    const lists: HookLists = {
        afterAdapter: [],
        afterQuery: [],
        beforeAdapter: [],
        beforeQuery: [],
        onError: [],
        onWarning: [],
    }
    for (const hooks of sources) {
        if (hooks === undefined) continue
        if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) {
            throw invalidConfiguration('hooks must be an object of functions')
        }
        for (const name of Object.keys(hooks)) {
            if (!hookNames.some((known) => known === name)) {
                throw invalidConfiguration(`Unknown hook "${name}"`)
            }
        }
        add(lists.afterAdapter, 'afterAdapter', hooks.afterAdapter)
        add(lists.afterQuery, 'afterQuery', hooks.afterQuery)
        add(lists.beforeAdapter, 'beforeAdapter', hooks.beforeAdapter)
        add(lists.beforeQuery, 'beforeQuery', hooks.beforeQuery)
        add(lists.onError, 'onError', hooks.onError)
        add(lists.onWarning, 'onWarning', hooks.onWarning)
    }
    return lists
}

const add = <THook>(list: THook[], name: string, hook: THook | undefined): void => {
    if (hook === undefined) return
    if (typeof hook !== 'function') throw invalidConfiguration(`Hook "${name}" must be a function`)
    list.push(hook)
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

/** Validate the configuration's structure, reporting every problem found. */
const configure = (options: unknown, report: Report): Configured => {
    const scopes = new Map<string, RuntimeScope>()
    if (!isRecord(options)) {
        report(invalidConfiguration('createInsight requires an options object'))
        return { plugins: [], scopes }
    }
    if (options.now !== undefined && typeof options.now !== 'function') {
        report(invalidConfiguration('now must be a function returning a Date'))
    }
    if ((options.providers === undefined) === (options.scopes === undefined)) {
        report(invalidConfiguration('Configure either providers for one Scope or scopes'))
    }
    let configured: [string, unknown][] = []
    if (options.scopes !== undefined) {
        if (isRecord(options.scopes)) configured = Object.entries(options.scopes)
        else report(invalidConfiguration('scopes must be an object of Providers'))
        if (configured.length === 0) report(invalidConfiguration('At least one Scope is required'))
    } else if (options.providers !== undefined) {
        configured = [[defaultScope, options.providers]]
    }
    for (const [name, providers] of configured) {
        if (!identifier.test(name) || reservedNames.has(name)) {
            report(invalidConfiguration(`Scope "${name}" must be a lower-camel-case identifier`))
            continue
        }
        scopes.set(
            name,
            runtimeScope(name, Array.isArray(providers) ? providers : [providers], report),
        )
    }
    return { plugins: pluginList(options.plugins, report), scopes }
}

const pluginList = (value: unknown, report: Report): InsightPlugin[] => {
    if (value === undefined) return []
    if (!Array.isArray(value)) {
        report(invalidConfiguration('plugins must be an array'))
        return []
    }
    const names = new Set<string>()
    const plugins: InsightPlugin[] = []
    for (const plugin of value) {
        if (!isPlugin(plugin)) {
            report(invalidConfiguration('Each plugin needs a name and a setup function'))
        } else if (!identifier.test(plugin.name) || reservedNames.has(plugin.name)) {
            report(
                invalidConfiguration(
                    `Plugin name "${plugin.name}" must be a lower-camel-case identifier that is not reserved`,
                ),
            )
        } else if (names.has(plugin.name)) {
            report(invalidConfiguration(`Plugin "${plugin.name}" is configured more than once`))
        } else {
            names.add(plugin.name)
            plugins.push(plugin)
        }
    }
    return plugins
}

const isPlugin = (value: unknown): value is InsightPlugin =>
    isRecord(value) && typeof value.name === 'string' && typeof value.setup === 'function'

const isProvider = (value: unknown): value is ProviderDefinition =>
    isRecord(value) &&
    typeof value.id === 'string' &&
    (value.adapters === undefined || isRecord(value.adapters)) &&
    (value.validate === undefined || typeof value.validate === 'function')

const runtimeScope = (
    name: string,
    providers: readonly unknown[],
    report: Report,
): RuntimeScope => {
    const providerIds = new Set<string>()
    const adapters: ScheduledAdapter[] = []
    const owners = new Map<string, ScheduledAdapter>()
    const valid: ProviderDefinition[] = []
    for (const provider of providers) {
        if (!isProvider(provider)) {
            report(invalidConfiguration(`Scope "${name}" has an invalid Provider`))
            continue
        }
        if (!providerIdentifier.test(provider.id)) {
            report(invalidConfiguration(`Provider id "${provider.id}" must use ASCII kebab-case`))
            continue
        }
        if (providerIds.has(provider.id)) {
            report(invalidConfiguration(`Provider id "${provider.id}" is duplicated`))
            continue
        }
        providerIds.add(provider.id)
        valid.push(provider)
        for (const [key, value] of Object.entries(provider.adapters ?? {})) {
            if (!identifier.test(key)) {
                report(
                    invalidConfiguration(
                        `Adapter key "${key}" for Provider "${provider.id}" must use lower camel case`,
                    ),
                )
                continue
            }
            if (!isMetricAdapter(value)) {
                report(invalidConfiguration(`Adapter "${key}" has an invalid definition`))
                continue
            }
            const adapter: ScheduledAdapter = {
                definition: value,
                id: `${provider.id}.${key}`,
                key,
                provider: provider.id,
                providerDefinition: provider,
                scope: name,
            }
            adapters.push(adapter)
            for (const metric of Object.keys(value.metrics)) {
                if (owners.has(metric)) {
                    report(metricCollision(metric, name))
                    continue
                }
                owners.set(metric, adapter)
            }
        }
    }
    return { adapters, name, owners, providers: valid }
}

const executionResult = (
    value: AdapterExecutionResult,
    adapter: ScheduledAdapter,
): AdapterExecutionResult => {
    if (!isRecord(value) || !isRecord(value.data)) {
        throw invalidQuery(`Adapter "${adapter.id}" returned an invalid execution result`)
    }
    return value
}

const describeInsight = (
    scopes: ReadonlyMap<string, RuntimeScope>,
    plugins: readonly ActivePlugin[],
): InsightDescription => {
    const described: Record<string, { adapters: Record<string, AdapterDescription> }> = {}
    for (const scope of scopes.values()) {
        const adapters: Record<string, AdapterDescription> = {}
        for (const adapter of scope.adapters) adapters[adapter.id] = describeAdapter(adapter)
        described[scope.name] = { adapters }
    }
    const pluginDescriptions: Record<string, unknown> = {}
    for (const { plugin, setup } of plugins) {
        pluginDescriptions[plugin.name] = setup.describe ? setup.describe() : {}
    }
    return { plugins: pluginDescriptions, scopes: described }
}

const describeAdapter = (adapter: ScheduledAdapter): AdapterDescription => {
    const { definition } = adapter
    const metrics: Record<string, AdapterDescription['metrics'][string]> = {}
    for (const [name, metric] of Object.entries(definition.metrics)) {
        metrics[name] = {
            ...(metric.aggregation === undefined
                ? {}
                : {
                      aggregation:
                          typeof metric.aggregation === 'string'
                              ? metric.aggregation
                              : { ...metric.aggregation },
                  }),
            ...(metric.description === undefined ? {} : { description: metric.description }),
            ...(metric.sortable === undefined ? {} : { sortable: metric.sortable }),
            ...(metric.unit === undefined ? {} : { unit: metric.unit }),
        }
    }
    const compiled = compiledDimensionsOf(definition)
    const dimensions: Record<string, AdapterDescription['dimensions'][string]> = {}
    for (const [name, input] of Object.entries(definition.dimensions)) {
        const dimension = compiled[name]!
        const description = typeof input === 'string' ? undefined : input.description
        dimensions[name] = {
            ...(description === undefined ? {} : { description }),
            nullable: dimension.nullable,
            operators: [...dimension.operators],
            type: dimension.type,
        }
    }
    const history = definition.history
    return {
        dimensions,
        ...(history
            ? {
                  history: {
                      dimensions: [...history.dimensions],
                      grains: [...history.grains],
                      metrics: [...history.metrics],
                      timezone: history.timezone,
                  },
              }
            : {}),
        metrics,
        provider: adapter.provider,
    }
}
