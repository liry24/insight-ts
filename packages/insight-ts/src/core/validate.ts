import { insightDiagnostics } from '../diagnostics/catalog.ts'
import { isMetricAdapter } from './adapter.ts'
import { invalidConfiguration, isInsightError, type InsightError } from './errors.ts'
import type { ProviderDefinition } from './schema.ts'
import { isObject, isRecord, prototypeNames } from './shared.ts'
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
    ...prototypeNames,
    'defineQuery',
    'describe',
    'query',
    'scopes',
    'then',
    'toJSON',
    'validateConfig',
])

type Report = (error: InsightError) => void

/** Any plugin, whatever its controller. */
type AnyPlugin = InsightPlugin<string, unknown>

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
    plugins: AnyPlugin[]
    scopes: Map<string, RuntimeScope>
}

export interface ActivePlugin {
    plugin: AnyPlugin
    setup: PluginSetup<unknown>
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
    const collect = (check: () => void) => {
        try {
            check()
        } catch (error) {
            if (!isInsightError(error)) throw error
            report(error)
        }
    }
    const configured = configure(options, report)
    if (diagnostics.length === 0) {
        const adapters = flattenAdapters(configured.scopes)
        const lookup = new Map<PluginAdapter, ScheduledAdapter>(
            adapters.map((item) => [item, item]),
        )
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
    }
    // Hooks are checked even when the rest of the configuration failed.
    collect(() => hookLists([isObject(options) ? options.hooks : undefined]))
    providerDiagnostics(configured.scopes, report)
    return validation(diagnostics)
}

/** Every adapter of every Scope, in configuration order. */
export const flattenAdapters = (scopes: ReadonlyMap<string, RuntimeScope>): ScheduledAdapter[] =>
    [...scopes.values()].flatMap((scope) => scope.adapters)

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
    plugins: readonly AnyPlugin[],
    context: SetupContext,
): ActivePlugin[] => {
    const activePlugins: ActivePlugin[] = []
    const adapters = Object.freeze([...context.adapters])
    for (const plugin of plugins) {
        let open = true
        const served: ScheduledAdapter[] = []
        let setup: PluginSetup<unknown>
        try {
            const value: unknown = plugin.setup(
                Object.freeze({
                    adapters,
                    execute: context.execute,
                    now: context.now,
                    serve(adapter: PluginAdapter, resolve: QueryResolver) {
                        if (!open)
                            throw invalidConfiguration('serve is available only during setup')
                        const scheduled = context.lookup.get(adapter)
                        if (!scheduled || typeof resolve !== 'function') {
                            throw invalidConfiguration(
                                `Plugin "${plugin.name}" served an unknown adapter`,
                            )
                        }
                        if (scheduled.resolver) {
                            throw invalidConfiguration(
                                `Adapter "${scheduled.id}" is already served by plugin "${scheduled.resolver.plugin}"`,
                            )
                        }
                        scheduled.resolver = { plugin: plugin.name, resolve }
                        served.push(scheduled)
                    },
                }),
            )
            if (!isPluginSetup(value)) {
                throw invalidConfiguration(
                    `Plugin "${plugin.name}" setup must return { controller?, describe?, hooks? }`,
                )
            }
            setup = value
        } catch (error) {
            // A failed setup leaves no resolver behind.
            for (const scheduled of served) delete scheduled.resolver
            throw error
        } finally {
            open = false
        }
        activePlugins.push({ plugin, setup })
    }
    return activePlugins
}

const isPluginSetup = (value: unknown): value is PluginSetup<unknown> =>
    isObject(value) &&
    (value.describe === undefined || typeof value.describe === 'function') &&
    (value.hooks === undefined || isObject(value.hooks))

const hookNames = [
    'afterAdapter',
    'afterQuery',
    'beforeAdapter',
    'beforeQuery',
    'onError',
    'onWarning',
] as const satisfies readonly (keyof InsightHooks)[]

const hookNameSet: ReadonlySet<string> = new Set(hookNames)

/** Check hook objects and list each hook's functions in order. */
export const hookLists = (sources: readonly (InsightHooks | undefined)[]): HookLists => {
    const lists: Record<string, unknown[]> = {}
    for (const name of hookNames) lists[name] = []
    for (const hooks of sources) {
        if (hooks === undefined) continue
        if (!isObject(hooks)) throw invalidConfiguration('hooks must be an object of functions')
        for (const name of Object.keys(hooks)) {
            if (!hookNameSet.has(name)) throw invalidConfiguration(`Unknown hook "${name}"`)
        }
        for (const name of hookNames) {
            const hook: unknown = hooks[name]
            if (hook === undefined) continue
            if (typeof hook !== 'function') {
                throw invalidConfiguration(`Hook "${name}" must be a function`)
            }
            lists[name]!.push(hook)
        }
    }
    // Every list holds only the functions checked above, under its own hook name.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return lists as unknown as HookLists
}

/** Validate the configuration's structure, reporting every problem found. */
export const configure = (options: unknown, report: Report): Configured => {
    const scopes = new Map<string, RuntimeScope>()
    if (!isObject(options)) {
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

const pluginList = (value: unknown, report: Report): AnyPlugin[] => {
    if (value === undefined) return []
    if (!Array.isArray(value)) {
        report(invalidConfiguration('plugins must be an array'))
        return []
    }
    const names = new Set<string>()
    const plugins: AnyPlugin[] = []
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

const isPlugin = (value: unknown): value is AnyPlugin =>
    isObject(value) && typeof value.name === 'string' && typeof value.setup === 'function'

const isProvider = (value: unknown): value is ProviderDefinition =>
    isObject(value) &&
    typeof value.id === 'string' &&
    (value.adapters === undefined || isObject(value.adapters)) &&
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
                    report(insightDiagnostics.INSIGHT_C1004({ metric, scope: name }))
                    continue
                }
                owners.set(metric, adapter)
            }
        }
    }
    return { adapters, name, owners, providers: valid }
}
