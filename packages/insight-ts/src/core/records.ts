import { InsightError, invalidConfiguration, invalidQuery } from './errors.ts'
import { mergePage } from './pagination.ts'
import { compareStrings, isRecord, requireRecord, uniqueStrings } from './shared.ts'
import { normalizeTimeRange, type TimeRange } from './time.ts'
import type { AdapterExecutionContext, CapabilityContract, QueryQuality } from './types.ts'

export type RecordScalar = boolean | number | string | null

export interface CanonicalRecordFilter<
    TField extends string = string,
    TOperator extends string = string,
> {
    field: TField | `attributes.${string}`
    operator: TOperator
    value: RecordScalar | readonly RecordScalar[]
}

export interface NormalizedRecordQuery<
    TField extends string = string,
    TOperator extends string = string,
> {
    limit?: number
    nativeCursor?: string
    time: TimeRange
    where?: readonly CanonicalRecordFilter<TField, TOperator>[]
}

export interface RecordCapabilityConfig<
    TName extends string,
    TField extends string,
    TOperator extends string,
    TRecord,
    TData extends object,
    TOutput extends { nativeCursor?: string; quality?: QueryQuality },
> {
    allowsRange?: (field: TField) => boolean
    compare: (left: TRecord, right: TRecord) => number
    data: (records: readonly TRecord[]) => TData
    extractRecords: (data: TData) => readonly TRecord[]
    flag: string
    id: (record: TRecord) => string
    label: string
    matches: (field: TField | 'attributes', value: unknown) => value is RecordScalar
    name: TName
    normalizeRecords: (output: TOutput) => readonly TRecord[]
    operators: ReadonlySet<TOperator>
    rangeOperators?: ReadonlySet<string>
    supportedFields: ReadonlySet<string>
}

export const isRecordScalar = (value: unknown): value is RecordScalar =>
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))

export const createRecordCapability = <
    TName extends string,
    TField extends string,
    TOperator extends string,
    TRecord,
    TData extends object,
    TOutput extends { nativeCursor?: string; quality?: QueryQuality },
>(
    config: RecordCapabilityConfig<TName, TField, TOperator, TRecord, TData, TOutput>,
) => {
    const labelLower = config.label.toLowerCase()
    const operatorSet: ReadonlySet<string> = config.operators
    const isOperator = (value: string): value is TOperator => operatorSet.has(value)
    const isField = (value: string, supported: readonly string[]): value is TField =>
        config.supportedFields.has(value) && supported.includes(value)

    interface RecordAdapterShape {
        attributes: true | readonly string[]
        filters: readonly TField[]
    }

    const isRecordAdapter = (value: object): value is RecordAdapterShape =>
        isRecord(value) &&
        value[config.flag] === true &&
        Array.isArray(value.filters) &&
        (value.attributes === true || Array.isArray(value.attributes))

    const commonFilters = (adapters: readonly RecordAdapterShape[]): readonly TField[] => {
        if (adapters.length === 0) return []
        const first = adapters[0]!.filters
        return adapters.length === 1
            ? first
            : first.filter((field) => adapters.slice(1).every((a) => a.filters.includes(field)))
    }

    const commonAttributes = (
        adapters: readonly RecordAdapterShape[],
    ): true | readonly string[] => {
        if (adapters.length === 0) return []
        if (adapters.length === 1) return adapters[0]!.attributes
        const bounded = adapters.find((a) => a.attributes !== true)?.attributes
        if (!bounded || !Array.isArray(bounded)) return true
        return bounded.filter((attr) =>
            adapters.every((a) => a.attributes === true || a.attributes.includes(attr)),
        )
    }

    const normalizeCondition = (
        field: CanonicalRecordFilter<TField, TOperator>['field'],
        sourceField: TField | 'attributes',
        input: unknown,
    ): CanonicalRecordFilter<TField, TOperator>[] => {
        const eq: string = 'eq'
        if (config.matches(sourceField, input) && isOperator(eq)) {
            return [{ field, operator: eq, value: input }]
        }
        const condition = requireRecord(input, `where.${field}`)
        const allowRange =
            sourceField !== 'attributes' && (config.allowsRange?.(sourceField) ?? false)
        const filters: CanonicalRecordFilter<TField, TOperator>[] = []
        for (const operator of Object.keys(condition).toSorted(compareStrings)) {
            if (!isOperator(operator) || (!allowRange && config.rangeOperators?.has(operator))) {
                throw invalidQuery(`where field "${field}" does not support operator "${operator}"`)
            }
            const value = condition[operator]
            const matchScalar = (item: unknown): item is RecordScalar =>
                config.matches(sourceField, item)
            if (operator === 'in' || operator === 'notIn') {
                const list: unknown[] | undefined = Array.isArray(value) ? value : undefined
                if (!list || list.length === 0 || !list.every(matchScalar)) {
                    throw invalidQuery(`where.${field}.${operator} is invalid`)
                }
                filters.push({ field, operator, value: list })
            } else if (matchScalar(value)) {
                filters.push({ field, operator, value })
            } else {
                throw invalidQuery(`where.${field}.${operator} is invalid`)
            }
        }
        if (filters.length === 0) throw invalidQuery(`where.${field} cannot be empty`)
        return filters
    }

    const normalizeWhere = (
        input: unknown,
        supportedFields: readonly TField[],
        supportedAttributes: true | readonly string[],
    ): readonly CanonicalRecordFilter<TField, TOperator>[] => {
        const where = requireRecord(input, 'where')
        const filters: CanonicalRecordFilter<TField, TOperator>[] = []
        for (const field of Object.keys(where).toSorted(compareStrings)) {
            if (field === 'attributes') {
                const attributes = requireRecord(where.attributes, 'where.attributes')
                for (const attr of Object.keys(attributes).toSorted(compareStrings)) {
                    if (supportedAttributes !== true && !supportedAttributes.includes(attr)) {
                        throw new InsightError(
                            'UNSUPPORTED_OPERATION',
                            `Unsupported ${labelLower} filter: attributes.${attr}`,
                        )
                    }
                    filters.push(
                        ...normalizeCondition(`attributes.${attr}`, 'attributes', attributes[attr]),
                    )
                }
                continue
            }
            if (!isField(field, supportedFields)) {
                throw new InsightError(
                    'UNSUPPORTED_OPERATION',
                    `Unsupported ${labelLower} filter: ${field}`,
                )
            }
            filters.push(...normalizeCondition(field, field, where[field]))
        }
        return filters
    }

    const contract: CapabilityContract<TName, NormalizedRecordQuery<TField, TOperator>> = {
        continue: (query, nativeCursor) => ({ ...query, nativeCursor }),
        key: (query) => JSON.stringify(query),
        merge(query, contributions) {
            if (
                contributions.length > 1 &&
                contributions.some(({ result }) => result.nativeCursor)
            ) {
                throw new InsightError(
                    'UNSUPPORTED_OPERATION',
                    `Multi-adapter ${config.label} pagination is not supported`,
                )
            }
            const pages = contributions.map(({ result }) =>
                // Record adapters canonicalize their result before Core invokes the contract.
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion
                config.extractRecords(result.data as TData),
            )
            const single = contributions.length === 1 ? contributions[0] : undefined
            if (single && query.limit !== undefined && pages[0]!.length > query.limit) {
                throw invalidQuery(`${config.label} adapter exceeded the requested limit`)
            }
            const merged = mergePage({
                compare: config.compare,
                id: config.id,
                ...(query.limit === undefined ? {} : { limit: query.limit }),
                pages,
            })
            return {
                ...(single
                    ? single.result.quality
                        ? { quality: single.result.quality }
                        : {}
                    : {
                          contributions: contributions.map(({ result }) =>
                              result.quality ? { quality: result.quality } : {},
                          ),
                      }),
                data: config.data(merged),
                ...(single?.result.nativeCursor
                    ? { nativeCursor: single.result.nativeCursor }
                    : {}),
            }
        },
        name: config.name,
        normalize(input, adapters) {
            const list = adapters.map((adapter) => {
                if (!isRecordAdapter(adapter)) {
                    throw invalidConfiguration(
                        `${config.label}s contract received an invalid adapter`,
                    )
                }
                return adapter
            })
            const query = requireRecord(input, `${config.label} query`)
            const time = requireRecord(query.time, 'time')
            if (typeof time.from !== 'string' || typeof time.to !== 'string') {
                throw invalidQuery('Time from and to must be ISO strings')
            }
            if (
                query.limit !== undefined &&
                (!Number.isInteger(query.limit) || Number(query.limit) <= 0)
            ) {
                throw invalidQuery('Query limit must be a positive integer')
            }
            return {
                ...(typeof query.limit === 'number' ? { limit: query.limit } : {}),
                time: normalizeTimeRange({ from: time.from, to: time.to }),
                ...(query.where === undefined
                    ? {}
                    : {
                          where: normalizeWhere(
                              query.where,
                              commonFilters(list),
                              commonAttributes(list),
                          ),
                      }),
            }
        },
        plan: (query, adapter) => (isRecordAdapter(adapter) ? { ...query } : undefined),
    }

    const adapterBase = (options: {
        attributes?: true | readonly string[]
        execute(
            query: NormalizedRecordQuery<TField, TOperator>,
            context: AdapterExecutionContext,
        ): TOutput | Promise<TOutput>
        filters?: readonly TField[]
    }) => ({
        attributes: options.attributes ?? ([] as readonly string[]),
        contract,
        async execute(
            query: NormalizedRecordQuery<TField, TOperator>,
            context: AdapterExecutionContext,
        ) {
            const output = await options.execute(query, context)
            return {
                data: config.data(config.normalizeRecords(output)),
                ...(output.nativeCursor ? { nativeCursor: output.nativeCursor } : {}),
                ...(output.quality ? { quality: output.quality } : {}),
            }
        },
        filters: uniqueStrings(options.filters ?? []),
    })

    return { adapterBase }
}
