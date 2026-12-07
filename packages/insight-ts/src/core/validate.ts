import { isMetricAdapter } from './adapter.ts'
import {
    invalidConfiguration,
    isInsightError,
    metricCollision,
    type InsightError,
} from './errors.ts'
import type { ProviderDefinition } from './schema.ts'
import { isRecord } from './shared.ts'
import type {
    ConfigValidation,
    CreateInsightOptions,
    InsightHooks,
    InsightPlugin,
    PluginAdapter,
    PluginContext,
    PluginSetup,
    QueryResolver,
} from './types.ts'

export const defaultScope = 'default'
const identifier = /^[a-z][A-Za-z0-9]*$/
const providerIdentifier = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
/** Client properties a Scope or plugin cannot take. */
const reservedNames: ReadonlySet<string> = new Set([
    'defineQuery',
    'describe',
    'query',
    'scopes',
    'then',
    'toJSON',
    'validateConfig',
])

type Report = (error: InsightError) => void

export interface ScheduledAdapter extends PluginAdapter {
    readonly providerDefinition: ProviderDefinition
    /** The plugin that answers `auto` and `history` queries, and its name. */
    resolver?: { readonly plugin: string; readonly resolve: QueryResolver }
}

export interface RuntimeScope {
    adapters: ScheduledAdapter[]
    name: string
    /** The adapter serving each Metric. Metric names are unique within a Scope. */
    owners: Map<string, ScheduledAdapter>
    providers: readonly ProviderDefinition[]
}

interface Configured {
    plugins: InsightPlugin[]
    scopes: Map<string, RuntimeScope>
}

export interface ActivePlugin {
    plugin: InsightPlugin
    setup: PluginSetup
}

export type HookLists = {
    readonly [K in keyof InsightHooks]-?: NonNullable<InsightHooks[K]>[]
}

/** What `setupPlugins` gives plugins, plus the adapters `serve` may claim. */
type SetupContext = Omit<PluginContext, 'serve'> & {
    readonly lookup: ReadonlyMap<PluginAdapter, ScheduledAdapter>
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
        const collect = (check: () => void) => {
            try {
                check()
            } catch (error) {
                if (!isInsightError(error)) throw error
                report(error)
            }
        }
        for (const plugin of configured.plugins) {
            collect(() => {
                const [active] = setupPlugins([plugin], {
                    adapters,
                    execute: () =>
                        Promise.reject(invalidConfiguration('Plugins cannot query during setup')),
                    lookup,
                    now: options.now ?? (() => new Date()),
                })
                hookLists([active?.setup.hooks])
            })
        }
        collect(() => hookLists([options.hooks]))
    }
    providerDiagnostics(configured.scopes, report)
    return validation(diagnostics)
}

export const validation = (diagnostics: readonly InsightError[]): ConfigValidation =>
    diagnostics.length === 0 ? { ok: true } : { diagnostics, ok: false }

/** Collect each Provider's own configuration diagnostics, once per Provider object. */
export const providerDiagnostics = (
    scopes: ReadonlyMap<string, RuntimeScope>,
    report: Report,
): void => {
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

/** Run each plugin's `setup`. `serve` lets one plugin answer an adapter's `auto` and `history` queries. */
export const setupPlugins = (
    plugins: readonly InsightPlugin[],
    context: SetupContext,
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

/** Check hook objects and list each hook's functions in order. */
export const hookLists = (sources: readonly (InsightHooks | undefined)[]): HookLists => {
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

/** Validate the configuration's structure, reporting every problem found. */
export const configure = (options: unknown, report: Report): Configured => {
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
