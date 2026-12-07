import { compiledDimensionsOf } from './adapter.ts'
import type { DimensionDefinition, MetricDefinition } from './schema.ts'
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
    const metrics: Record<string, MetricDefinition> = {}
    for (const [name, metric] of Object.entries(definition.metrics)) {
        const { aggregation, description, sortable, unit } = metric
        const described: MetricDefinition = {}
        if (aggregation !== undefined) {
            described.aggregation =
                typeof aggregation === 'string' ? aggregation : { ...aggregation }
        }
        if (description !== undefined) described.description = description
        if (sortable !== undefined) described.sortable = sortable
        if (unit !== undefined) described.unit = unit
        metrics[name] = described
    }
    const compiled = compiledDimensionsOf(definition)
    const dimensions: Record<
        string,
        Required<Omit<DimensionDefinition, 'description'>> & DimensionDefinition
    > = {}
    for (const [name, input] of Object.entries(definition.dimensions)) {
        const { nullable, operators, type } = compiled[name]!
        const dimension: Required<Omit<DimensionDefinition, 'description'>> & DimensionDefinition =
            {
                nullable,
                operators: [...operators],
                type,
            }
        if (typeof input !== 'string' && input.description !== undefined) {
            dimension.description = input.description
        }
        dimensions[name] = dimension
    }
    const description: { -readonly [K in keyof AdapterDescription]: AdapterDescription[K] } = {
        dimensions,
        metrics,
        provider: adapter.provider,
    }
    const { history } = definition
    if (history) {
        description.history = {
            dimensions: [...history.dimensions],
            grains: [...history.grains],
            metrics: [...history.metrics],
            timezone: history.timezone,
        }
    }
    return description
}
