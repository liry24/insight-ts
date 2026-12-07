import { compiledDimensionsOf } from './adapter.ts'
import type { AdapterDescription, InsightDescription } from './types.ts'
import type { ActivePlugin, RuntimeScope, ScheduledAdapter } from './validate.ts'

/** `insight.describe()`: Scopes, adapters, and plugins as pure JSON, without I/O. */
export const describeInsight = (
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
