/**
 * The API for writing Metric adapters and custom Providers. Applications query through
 * `createInsight` and need nothing from this entrypoint.
 */
export { defineMetricAdapter, type MetricAdapterOptions } from '../core/adapter.ts'
export type { MetricHistoryOptions } from '../core/materialize.ts'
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
    HistoryMaterializer,
    HistoryPart,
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
