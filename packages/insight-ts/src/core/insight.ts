import { InsightError, invalidConfiguration, invalidQuery } from './errors.ts'
import { compileEvents, deliverEvent, type EventValidator } from './events.ts'
import { cursorBinding, decodeCursor, encodeCursor, invalidCursor } from './pagination.ts'
import { mergeQuality } from './quality.ts'
import { isRecord } from './shared.ts'
import type {
    AdapterExecute,
    AdapterExecutionResult,
    AdapterRequest,
    CapabilityAdapterDefinition,
    CapabilityContract,
    CapabilityExecutionResult,
    CreateInsightOptions,
    Event,
    EventDestination,
    InsightClient,
    InsightCursor,
    InstrumentationSpan,
    ProviderDefinition,
    QueryExecutionOptions,
    QueryResult,
    RuntimeAdapter,
} from './types.ts'

const concurrency = 8
const defaultScope = 'default'
const reservedCapabilityNames = new Set(['history', 'scope', 'then', 'track'])
const identifier = /^[a-z][A-Za-z0-9]*$/
const noopSpan: InstrumentationSpan = { recordException() {}, setAttribute() {} }

type NativeResult = AdapterExecutionResult<unknown, object>

interface ScheduledAdapter extends RuntimeAdapter {
    live: AdapterExecute
    run: AdapterExecute
}

interface RuntimeCapability {
    adapters: ScheduledAdapter[]
    contract: CapabilityContract
    definitions: CapabilityAdapterDefinition[]
    name: string
    scope: string
}

interface RuntimeScope {
    adapters: ScheduledAdapter[]
    capabilities: Map<string, RuntimeCapability>
    destinations: readonly EventDestination[]
    name: string
}

interface Plan {
    execute: AdapterExecute
    key: string
    query: unknown
    source: ScheduledAdapter
}

interface Caller {
    aborted: () => void
    reject: (reason?: unknown) => void
    resolve: (value: NativeResult) => void
    signal?: AbortSignal
}

interface Execution {
    callers: Set<Caller>
    controller?: AbortController
    count: number
    plan: Plan
}

/** Validates and delivers events for one Scope; the browser relay uses it in two phases. */
export interface TrackPipeline {
    deliver(event: Event): Promise<void>
    prepare(
        name: string,
        properties: unknown,
        origin: Event['origin'],
        context?: Event['context'],
    ): Promise<Event>
}

const pipelines = new WeakMap<object, TrackPipeline>()

export const trackPipeline = (client: object): TrackPipeline | undefined => pipelines.get(client)

const createPlan = (source: ScheduledAdapter, query: unknown, mode: 'live' | 'run'): Plan => {
    const key = source.definition.contract.key(query)
    if (typeof key !== 'string') {
        throw invalidQuery(`Adapter "${source.id}" returned a non-string query key`)
    }
    return {
        execute: source[mode],
        key: `${source.scope}\0${source.id}\0${mode}\0${key}`,
        query,
        source,
    }
}

export const createInsight = <const TOptions extends CreateInsightOptions>(
    options: TOptions,
): InsightClient<TOptions> => {
    const now = options.now ?? (() => new Date())
    const validators = compileEvents(options.events)
    const scopes = runtimeScopes(options)
    const adapters = [...scopes.values()].flatMap((scope) => scope.adapters)
    const adapterLookup = new Map<RuntimeAdapter, ScheduledAdapter>(
        adapters.map((adapter) => [adapter, adapter]),
    )

    const instrument = <T>(
        name: string,
        attributes: Readonly<Record<string, boolean | number | string>>,
        operation: (span: InstrumentationSpan) => Promise<T>,
    ): Promise<T> =>
        options.instrumentation
            ? Promise.resolve(options.instrumentation.run(name, attributes, operation))
            : operation(noopSpan)

    const executions = new Map<string, Execution>()
    const pending: Execution[] = []
    let pendingHead = 0
    let active = 0
    let flushQueued = false

    const finish = (
        execution: Execution,
        result: { reason: unknown } | { value: NativeResult },
    ) => {
        if (executions.get(execution.plan.key) === execution) executions.delete(execution.plan.key)
        if (execution.callers.size === 1) {
            const [caller] = execution.callers
            execution.callers.clear()
            if (!caller) return
            caller.signal?.removeEventListener('abort', caller.aborted)
            if ('reason' in result) caller.reject(result.reason)
            else caller.resolve(result.value)
            return
        }
        const callers = [...execution.callers]
        execution.callers.clear()
        for (let index = 0; index < callers.length; index += 1) {
            const caller = callers[index]!
            caller.signal?.removeEventListener('abort', caller.aborted)
            if ('reason' in result) caller.reject(result.reason)
            else caller.resolve(index === 0 ? result.value : structuredClone(result.value))
        }
    }

    const start = async (execution: Execution, flushSize: number) => {
        const { query, source } = execution.plan
        try {
            const value = await instrument(
                'insight.provider.execute',
                {
                    'insight.provider': source.provider.id,
                    'insight.scheduler.flush.size': flushSize,
                },
                async (span) => {
                    try {
                        return executionResult(
                            await execution.plan.execute(query, {
                                adapter: source.id,
                                now,
                                provider: source.provider.id,
                                scope: source.scope,
                                ...(execution.controller
                                    ? { signal: execution.controller.signal }
                                    : {}),
                            }),
                        )
                    } finally {
                        span.setAttribute('insight.request.count', execution.count)
                        span.setAttribute(
                            'insight.scheduler.deduplicated.count',
                            execution.count - 1,
                        )
                    }
                },
            )
            finish(execution, { value })
        } catch (reason) {
            finish(execution, { reason })
        } finally {
            active -= 1
            flush()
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
            void start(ready[index]!, ready.length)
    }

    const schedule = (plan: Plan, signal?: AbortSignal): Promise<NativeResult> => {
        signal?.throwIfAborted()
        let execution = executions.get(plan.key)
        if (!execution) {
            execution = {
                callers: new Set(),
                ...(signal ? { controller: new AbortController() } : {}),
                count: 0,
                plan,
            }
            executions.set(plan.key, execution)
            pending.push(execution)
            if (!flushQueued) {
                flushQueued = true
                queueMicrotask(flush)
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

    const history = options.history?.attach({
        adapters,
        execute: (requests: readonly AdapterRequest[], execution: QueryExecutionOptions = {}) => {
            execution.signal?.throwIfAborted()
            return Promise.all(
                requests.map(({ query, source }) => {
                    // History may run only the adapters Core gave it.
                    const adapter = adapterLookup.get(source)
                    if (!adapter) throw invalidConfiguration('History requested an unknown adapter')
                    return schedule(createPlan(adapter, query, 'live'), execution.signal)
                }),
            )
        },
        ...(options.instrumentation ? { instrumentation: options.instrumentation } : {}),
        now,
    })
    if (history) {
        for (const adapter of adapters) adapter.run = history.wrap(adapter) ?? adapter.live
    }

    const query = async (
        capability: RuntimeCapability,
        input: unknown,
        execution: QueryExecutionOptions,
    ): Promise<QueryResult<Record<PropertyKey, unknown>, object>> => {
        const { adapters: sources, contract, definitions, name, scope } = capability
        if (!isRecord(input)) throw invalidQuery(`${name} query must be an object`)
        let cursor: unknown
        let canonical: Record<string, unknown>
        if (Object.hasOwn(input, 'cursor')) {
            ;({ cursor, ...canonical } = input)
        } else {
            canonical = input
        }
        const normalized = contract.normalize(canonical, definitions)
        const queryKey = contract.key(normalized)
        if (typeof queryKey !== 'string') {
            throw invalidQuery(`Capability "${name}" returned a non-string query key`)
        }
        const continuation = cursor === undefined ? undefined : decodeCursor(cursor)
        if (continuation && !contract.continue) {
            throw new InsightError(
                'UNSUPPORTED_OPERATION',
                `Capability "${name}" does not support pagination`,
            )
        }
        const current = continuation
            ? contract.continue!(normalized, continuation.nativeCursor)
            : normalized
        const plans: Plan[] = []
        for (let index = 0; index < sources.length; index += 1) {
            const source = sources[index]!
            const adapterQuery = contract.plan(current, source.definition)
            if (adapterQuery !== undefined) plans.push(createPlan(source, adapterQuery, 'run'))
        }
        const binding = (source: RuntimeAdapter) =>
            cursorBinding([scope, name, queryKey, source.id])
        const expectedBinding =
            continuation && plans.length === 1 ? await binding(plans[0]!.source) : undefined
        if (continuation && (plans.length !== 1 || continuation.binding !== expectedBinding)) {
            throw invalidCursor()
        }
        execution.signal?.throwIfAborted()
        let merged: CapabilityExecutionResult
        if (plans.length === 1) {
            const plan = plans[0]!
            const result = await schedule(plan, execution.signal)
            merged = executionResult(
                contract.merge(current, [{ adapter: plan.source, plan: plan.query, result }]),
            )
        } else {
            const results = await Promise.all(plans.map((item) => schedule(item, execution.signal)))
            merged = executionResult(
                contract.merge(
                    current,
                    plans.map((item, index) => ({
                        adapter: item.source,
                        plan: item.query,
                        result: results[index]!,
                    })),
                ),
            )
        }
        const nativeCursor = merged.nativeCursor
        if (nativeCursor !== undefined) {
            if (!contract.continue || plans.length !== 1) {
                throw new InsightError(
                    'UNSUPPORTED_OPERATION',
                    `Capability "${name}" cannot continue this query`,
                )
            }
            if (nativeCursor === continuation?.nativeCursor) {
                throw invalidQuery('Adapter returned a repeated native cursor')
            }
        }
        const next =
            nativeCursor === undefined
                ? undefined
                : encodeCursor({
                      binding: expectedBinding ?? (await binding(plans[0]!.source)),
                      nativeCursor,
                  })
        return queryResult(merged, now(), next)
    }

    const scopedClient = (scope: RuntimeScope) => {
        const pipeline: TrackPipeline = {
            async deliver(event) {
                if (scope.destinations.length === 0) {
                    throw new InsightError(
                        'CAPABILITY_UNAVAILABLE',
                        'No Provider event destination is configured in the Scope',
                    )
                }
                await deliverEvent(scope.destinations, event)
            },
            async prepare(
                name,
                properties,
                origin,
                context = options.instrumentation?.activeTraceContext?.(),
            ) {
                const validator: EventValidator | undefined = validators.get(name)
                if (!validator) throw new InsightError('INVALID_EVENT', `Unknown event: ${name}`)
                return {
                    ...(context ? { context } : {}),
                    id: crypto.randomUUID(),
                    name,
                    origin,
                    properties: await validator(properties),
                    timestamp: now().toISOString(),
                }
            },
        }
        const client: Record<string, unknown> = Object.create(null)
        Object.defineProperty(client, 'track', {
            enumerable: true,
            value: (name: string, properties?: unknown) => {
                // Events belong to the caller's span, not Insight's own Track span.
                const context = options.instrumentation?.activeTraceContext?.()
                return instrument(
                    'insight.event.track',
                    { 'insight.event.name': name, 'insight.scope': scope.name },
                    async () =>
                        pipeline.deliver(
                            await pipeline.prepare(name, properties, 'server', context),
                        ),
                )
            },
        })
        for (const capability of scope.capabilities.values()) {
            Object.defineProperty(client, capability.name, {
                enumerable: true,
                value: (input: unknown, execution: QueryExecutionOptions = {}) =>
                    instrument('insight.query', { 'insight.scope': scope.name }, async () => {
                        execution.signal?.throwIfAborted()
                        return query(capability, input, execution)
                    }),
            })
        }
        pipelines.set(client, pipeline)
        return client
    }

    const clients = new Map([...scopes.values()].map((scope) => [scope.name, scopedClient(scope)]))
    const client = options.scopes
        ? {
              scope(name: string) {
                  const scoped = clients.get(name)
                  if (!scoped) throw new InsightError('SOURCE_NOT_FOUND', `Unknown Scope: ${name}`)
                  return scoped
              },
          }
        : clients.get(defaultScope)!
    if (history)
        Object.defineProperty(client, 'history', { enumerable: true, value: history.controller })

    // Configuration validation and generated methods preserve the erased generic contract.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return client as unknown as InsightClient<TOptions>
}

const runtimeScopes = (options: CreateInsightOptions): Map<string, RuntimeScope> => {
    if ((options.providers === undefined) === (options.scopes === undefined)) {
        throw invalidConfiguration('Configure either providers for one Scope or scopes')
    }
    const configured = options.scopes
        ? Object.entries(options.scopes)
        : [[defaultScope, options.providers!] as const]
    if (configured.length === 0) throw invalidConfiguration('At least one Scope is required')
    return new Map(
        configured.map(([name, providers]) => {
            if (!identifier.test(name)) {
                throw invalidConfiguration(`Scope "${name}" must be a lower-camel-case identifier`)
            }
            return [name, runtimeScope(name, providers)]
        }),
    )
}

const runtimeScope = (name: string, providers: readonly ProviderDefinition[]): RuntimeScope => {
    const providerIds = new Set<string>()
    const adapters: ScheduledAdapter[] = []
    const capabilities = new Map<string, RuntimeCapability>()
    const destinations: EventDestination[] = []
    for (const provider of providers) {
        if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(provider.id)) {
            throw invalidConfiguration(`Provider id "${provider.id}" must use ASCII kebab-case`)
        }
        if (providerIds.has(provider.id)) {
            throw invalidConfiguration(`Provider id "${provider.id}" is duplicated`)
        }
        providerIds.add(provider.id)
        const destination = provider.events
        if (destination) destinations.push(destination)
        for (const [key, value] of Object.entries(provider.adapters ?? {})) {
            if (!identifier.test(key)) {
                throw invalidConfiguration(
                    `Adapter key "${key}" for Provider "${provider.id}" must use lower camel case`,
                )
            }
            if (!isAdapterDefinition(value)) {
                throw invalidConfiguration(`Adapter "${key}" has an invalid definition`)
            }
            const contract = value.contract
            if (!identifier.test(contract.name) || reservedCapabilityNames.has(contract.name)) {
                throw invalidConfiguration(`Capability name "${contract.name}" is not allowed`)
            }
            const live: AdapterExecute = async (query, context) => value.execute(query, context)
            const adapter: ScheduledAdapter = {
                definition: value,
                id: `${provider.id}.${key}`,
                key,
                live,
                provider,
                run: live,
                scope: name,
            }
            adapters.push(adapter)
            const capability = capabilities.get(contract.name)
            if (capability && capability.contract !== contract) {
                throw invalidConfiguration(
                    `Capability "${contract.name}" uses conflicting contracts in Scope "${name}"`,
                )
            }
            if (capability) {
                capability.adapters.push(adapter)
                capability.definitions.push(value)
            } else {
                capabilities.set(contract.name, {
                    adapters: [adapter],
                    contract,
                    definitions: [value],
                    name: contract.name,
                    scope: name,
                })
            }
        }
    }
    for (const capability of capabilities.values()) {
        capability.contract.validate?.(capability.definitions)
    }
    return { adapters, capabilities, destinations, name }
}

const queryResult = (
    result: CapabilityExecutionResult,
    queriedAt: Date,
    next?: InsightCursor,
): QueryResult<Record<PropertyKey, unknown>, object> => {
    if (!isRecord(result.data) || Object.hasOwn(result.data, 'meta')) {
        throw invalidQuery('Capability data must be an object without a meta field')
    }
    if (result.meta !== undefined && !isRecord(result.meta)) {
        throw invalidQuery('Capability metadata must be an object')
    }
    const quality =
        result.contributions && result.contributions.length > 0
            ? mergeQuality([
                  result.quality,
                  // A contribution without Quality still counts as a live source for `source`.
                  ...result.contributions.map((contribution) => contribution.quality ?? {}),
              ])
            : result.quality !== undefined
              ? mergeQuality([result.quality])
              : undefined
    return {
        ...result.data,
        meta: {
            ...result.meta,
            ...(next ? { pagination: { next } } : {}),
            ...(quality ? { quality } : {}),
            queriedAt: queriedAt.toISOString(),
        },
    }
}

const executionResult = <T extends NativeResult>(value: T): T => {
    if (!isRecord(value) || !Object.hasOwn(value, 'data')) {
        throw invalidQuery('Adapter returned an invalid execution result')
    }
    if (
        value.nativeCursor !== undefined &&
        (typeof value.nativeCursor !== 'string' || value.nativeCursor.length === 0)
    ) {
        throw invalidQuery('Adapter native cursor must be a non-empty string')
    }
    return value
}

const isAdapterDefinition = (value: unknown): value is CapabilityAdapterDefinition =>
    isRecord(value) &&
    isRecord(value.contract) &&
    typeof value.contract.name === 'string' &&
    typeof value.contract.normalize === 'function' &&
    typeof value.contract.plan === 'function' &&
    typeof value.contract.key === 'function' &&
    typeof value.contract.merge === 'function' &&
    typeof value.execute === 'function'
