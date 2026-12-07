/**
 * The API for writing Metric adapters and custom Providers. Applications query through
 * `createInsight` and need nothing from this entrypoint.
 */
export {
    defineMetricAdapter,
    type MetricAdapterOptions,
    type MetricHistoryOptions,
} from '../core/adapter.ts'
export type {
    AdapterExecutionContext,
    AdapterExecutionResult,
    CanonicalWhere,
    DimensionDefinition,
    DimensionDefinitions,
    DimensionInput,
    DimensionValue,
    DimensionValueType,
    Grain,
    HistoryCapability,
    HistoryGrain,
    MetricAdapterDefinition,
    MetricAdapterOutput,
    MetricAggregation,
    MetricData,
    MetricDefinition,
    MetricDefinitions,
    MetricMeta,
    MetricOrder,
    MetricRow,
    MetricValues,
    NormalizedMetricQuery,
    WhereOperator,
} from '../core/schema.ts'
