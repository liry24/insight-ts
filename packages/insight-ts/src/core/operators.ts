import type { DimensionValueType } from './schema.ts'

/** Operators every dimension type supports. */
export const baseOperators = ['eq', 'ne', 'in', 'notIn', 'isNull', 'isNotNull'] as const
/** Operators of `string` dimensions. */
export const stringOperators = ['contains', 'notContains', 'matches'] as const
/** Operators of ordered dimensions: `number`, `date`, and `datetime`. */
export const rangeOperators = ['gt', 'gte', 'lt', 'lte'] as const

/** A filter operator in `where`. */
export type WhereOperator =
    | (typeof baseOperators)[number]
    | (typeof stringOperators)[number]
    | (typeof rangeOperators)[number]

/** The operators a dimension of `TType` supports unless it lists its own. */
export type DefaultOperator<TType> =
    | (typeof baseOperators)[number]
    | (TType extends 'string' ? (typeof stringOperators)[number] : never)
    | (TType extends 'number' | 'date' | 'datetime' ? (typeof rangeOperators)[number] : never)

const allOperators: ReadonlySet<string> = new Set<WhereOperator>([
    ...baseOperators,
    ...stringOperators,
    ...rangeOperators,
])

export const isWhereOperator = (value: unknown): value is WhereOperator =>
    typeof value === 'string' && allOperators.has(value)

/** The operators a dimension of `type` supports unless it lists its own. */
export const defaultOperators = (type: DimensionValueType): readonly WhereOperator[] =>
    type === 'string'
        ? [...baseOperators, ...stringOperators]
        : type === 'boolean'
          ? baseOperators
          : [...baseOperators, ...rangeOperators]

const dimensionValueTypes: ReadonlySet<unknown> = new Set<DimensionValueType>([
    'boolean',
    'date',
    'datetime',
    'number',
    'string',
])

export const isDimensionValueType = (value: unknown): value is DimensionValueType =>
    dimensionValueTypes.has(value)
