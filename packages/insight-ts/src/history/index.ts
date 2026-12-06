import { InsightError, invalidConfiguration, invalidQuery } from '../core/errors.ts'
import { mergeQuality } from '../core/quality.ts'
import { isRecord, textEncoder, toHex } from '../core/shared.ts'
import { normalizeTimeRange, normalizeTimestamp, type TimeRange } from '../core/time.ts'
import type {
    AdapterExecutionContext,
    AdapterExecutionResult,
    HistoryExtension,
    HistoryMaterializer,
    HistoryPart,
    HistoryRuntime,
    HistoryRuntimeContext,
    InstrumentationSpan,
    QueryQuality,
    RuntimeAdapter,
} from '../core/types.ts'
import { floorZoned, isTimeZone, nextZoned, type CalendarUnit } from '../core/zoned.ts'

/**
 * The key-value operations History uses. An unstorage `Storage`, such as Nitro's
 * `useStorage('insight')`, satisfies it. History never lists keys.
 */
export interface HistoryStorage {
    getItem(key: string): unknown
    getItems?(keys: string[]): Promise<readonly { key: string; value: unknown }[]>
    removeItem(key: string): unknown
    setItem(key: string, value: object): unknown
}

/** Limit History to some Scopes or capabilities. Omitted lists select everything. */
export interface HistorySelection {
    capabilities?: readonly string[]
    scopes?: readonly string[]
}

export interface HistoryOptions extends HistorySelection {
    storage: HistoryStorage
}

export interface HistoryController {
    /** Delete stored partitions that end at or before `before`. */
    expire(options: { before: string } & HistorySelection): Promise<{ deleted: number }>
    /** Capture every stable partition that overlaps `range` and is not stored yet. */
    sync(
        options: { range: TimeRange } & HistorySelection,
    ): Promise<{ fetched: number; skipped: number }>
}

export const createHistory = (options: HistoryOptions): HistoryExtension<HistoryController> => {
    const storage = requireStorage(options)
    const selection = selectionOf(options, invalidConfiguration)
    return { attach: (context) => attachHistory(storage, selection, context) }
}

const prefix = 'history:v5'
const rootKey = `${prefix}:targets`
const maximumPartitions = 1000
const maximumGaps = 3

type NativeResult = AdapterExecutionResult<unknown, object>
type Materializer = HistoryMaterializer

interface Target {
    adapter: RuntimeAdapter
    hash: string
    materializer: Materializer
}

interface TargetInfo {
    adapter: string
    capability: string
    scope: string
}

interface Partition {
    end: number
    fromIso: string
    /** The compact start time, which names the partition in its manifest. */
    id: string
    key: string
    start: number
}

interface PartitionDocument {
    from: string
    observedAt: string
    payload: unknown
    quality?: QueryQuality
    to: string
    v: 5
}

interface LoadedPartition {
    document: PartitionDocument
    toMs: number
}

const attachHistory = (
    storage: HistoryStorage,
    configured: HistorySelection,
    context: HistoryRuntimeContext,
): HistoryRuntime<HistoryController> => {
    const candidates = context.adapters.filter((adapter) => {
        const materializer = adapter.definition.materialize
        if (materializer) validateMaterializer(adapter, materializer)
        return materializer !== undefined
    })
    const adapters = select(candidates, configured, invalidConfiguration)
    const resolvedTargets = new Map<RuntimeAdapter, Target>()
    const pendingTargets = new Map<RuntimeAdapter, Promise<Target>>()
    const target = (adapter: RuntimeAdapter): Promise<Target> => {
        const ready = resolvedTargets.get(adapter)
        if (ready) return Promise.resolve(ready)
        let pending = pendingTargets.get(adapter)
        if (!pending) {
            pending = createTarget(adapter).then((created) => {
                resolvedTargets.set(adapter, created)
                return created
            })
            pendingTargets.set(adapter, pending)
        }
        return pending
    }

    const instrument = <T>(
        name: string,
        operation: (span: InstrumentationSpan) => Promise<T>,
    ): Promise<T> =>
        context.instrumentation
            ? Promise.resolve(context.instrumentation.run(name, {}, operation))
            : operation(noopSpan)

    const read = async (
        partitions: readonly Partition[],
    ): Promise<Map<string, LoadedPartition>> => {
        const keys = partitions.map(({ key }) => key)
        let values: readonly unknown[]
        if (storage.getItems) {
            const items = new Map(
                (await storage.getItems(keys)).map(({ key, value }) => [key, value]),
            )
            values = keys.map((key) => items.get(key))
        } else {
            values = await Promise.all(keys.map(async (key) => storage.getItem(key)))
        }
        const documents = new Map<string, LoadedPartition>()
        for (const [index, partition] of partitions.entries()) {
            const loaded = partitionDocument(values[index], partition)
            if (loaded) documents.set(partition.key, loaded)
        }
        return documents
    }

    const answer = async (
        { adapter, hash, materializer }: Target,
        query: unknown,
        range: TimeRange,
        execution: AdapterExecutionContext,
    ): Promise<NativeResult> => {
        const live = async () => withSource(await execute(adapter, query, execution), 'live')
        const partitions = partitionsFor(hash, materializer, range)
        if (!partitions) return live()
        const documents = await read(partitions)
        const from = Date.parse(range.from)
        const to = Date.parse(range.to)
        const stored: HistoryPart[] = []
        const gaps: [number, number][] = []
        let cursor = from
        for (const partition of partitions) {
            const loaded = documents.get(partition.key)
            if (!loaded) continue
            const start = Math.max(from, partition.start)
            const end = Math.min(to, loaded.toMs)
            if (start >= end) continue
            if (start > cursor) gaps.push([cursor, start])
            cursor = end
            stored.push({
                payload: loaded.document.payload,
                ...(loaded.document.quality ? { quality: loaded.document.quality } : {}),
                range: {
                    from: start === partition.start ? partition.fromIso : iso(start),
                    to: end === loaded.toMs ? loaded.document.to : iso(end),
                },
            })
        }
        if (cursor < to) gaps.push([cursor, to])
        if (stored.length === 0 || gaps.length > maximumGaps) return live()
        const fresh = await Promise.all(
            gaps.map(async ([start, end]): Promise<HistoryPart> => {
                const gap = isoRange(start, end)
                const result = await execute(adapter, materializer.capture(gap), execution)
                return {
                    ...(result.meta ? { meta: result.meta } : {}),
                    payload: materializer.store(result),
                    ...(result.quality ? { quality: result.quality } : {}),
                    range: gap,
                }
            }),
        )
        const parts = fresh.length === 0 ? stored : [...stored, ...fresh]
        const restored = materializer.restore(query, parts)
        return {
            ...restored,
            quality: {
                ...mergeQuality([restored.quality, ...parts.map((part) => part.quality)]),
                source: gaps.length > 0 ? 'mixed' : 'history',
            },
        }
    }

    const syncTarget = async (
        { adapter, hash, materializer }: Target,
        range: TimeRange,
        now: number,
    ): Promise<{ fetched: number; skipped: number }> => {
        const partitions = partitionsFor(hash, materializer, range)
        if (!partitions) {
            throw invalidQuery(`History sync range spans more than ${maximumPartitions} partitions`)
        }
        const stableLimit = floorZoned(now, materializer.grain, materializer.timezone)
        const documents = await read(partitions)
        const observedAt = iso(now)
        let fetched = 0
        let skipped = 0
        const settled = await Promise.allSettled(
            partitions.map(async (partition) => {
                const end = Math.min(partition.end, stableLimit)
                if (end <= partition.start) return
                const existing = documents.get(partition.key)
                const storedEnd = existing ? existing.toMs : partition.start
                if (storedEnd >= end) {
                    skipped += 1
                    return
                }
                const [result] = await context.execute([
                    {
                        query: materializer.capture({ from: partition.fromIso, to: iso(end) }),
                        source: adapter,
                    },
                ])
                fetched += 1
                const stableEnd = Math.min(end, provisionalLimit(result!, materializer))
                if (stableEnd <= storedEnd) return
                const toIso = iso(stableEnd)
                const document: PartitionDocument = {
                    from: partition.fromIso,
                    observedAt,
                    payload: materializer.store(result!),
                    ...(result!.quality ? { quality: result!.quality } : {}),
                    to: toIso,
                    v: 5,
                }
                await storage.setItem(partition.key, document)
                documents.set(partition.key, { document, toMs: stableEnd })
            }),
        )
        // Record every stored partition, including ones an earlier interrupted sync wrote.
        const manifestKey = `${prefix}:${hash}:partitions`
        const manifest = partitionManifest(await storage.getItem(manifestKey))
        let changed = false
        for (const partition of partitions) {
            if (!documents.has(partition.key)) continue
            const end = iso(partition.end)
            if (manifest[partition.id] !== end) {
                manifest[partition.id] = end
                changed = true
            }
        }
        if (changed) await storage.setItem(manifestKey, { partitions: manifest, v: 5 })
        const failure = settled.find((result) => result.status === 'rejected')
        if (failure) throw failure.reason
        return { fetched, skipped }
    }

    const sync: HistoryController['sync'] = async (options) => {
        const input = requireOptions(options, 'History sync')
        // `range` is checked as an object by normalizeTimeRange.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const range = normalizeTimeRange(input.range as TimeRange)
        const selected = select(adapters, callSelection(input), invalidQuery)
        const now = context.now().getTime()
        return instrument('insight.history.sync', async (span) => {
            const resolved = await Promise.all(selected.map(target))
            const results = await Promise.allSettled(
                resolved.map((item) => syncTarget(item, range, now)),
            )
            const root = targetManifest(await storage.getItem(rootKey))
            const missing = resolved.filter(({ hash }) => !Object.hasOwn(root, hash))
            if (missing.length > 0) {
                for (const { adapter, hash } of missing) {
                    root[hash] = {
                        adapter: adapter.id,
                        capability: adapter.definition.contract.name,
                        scope: adapter.scope,
                    }
                }
                await storage.setItem(rootKey, { targets: root, v: 5 })
            }
            const total = { fetched: 0, skipped: 0 }
            for (const result of results) {
                if (result.status === 'rejected') throw result.reason
                total.fetched += result.value.fetched
                total.skipped += result.value.skipped
            }
            span.setAttribute('insight.history.fetched', total.fetched)
            span.setAttribute('insight.history.skipped', total.skipped)
            return total
        })
    }

    const expire: HistoryController['expire'] = async (options) => {
        const input = requireOptions(options, 'History expire')
        const before = Date.parse(normalizeTimestamp(input.before, 'History expire before'))
        const selection = callSelection(input)
        select(adapters, selection, invalidQuery)
        return instrument('insight.history.expire', async (span) => {
            const root = targetManifest(await storage.getItem(rootKey))
            const removed = await Promise.all(
                Object.entries(root)
                    .filter(([, info]) => included(info, configured) && included(info, selection))
                    .map(async ([hash]) => {
                        const manifestKey = `${prefix}:${hash}:partitions`
                        const manifest = partitionManifest(await storage.getItem(manifestKey))
                        const expired = Object.keys(manifest).filter(
                            (id) => Date.parse(manifest[id]!) <= before,
                        )
                        if (expired.length === 0) return { count: 0, empty: false, hash }
                        await Promise.all(
                            expired.map(async (id) =>
                                storage.removeItem(`${prefix}:${hash}:${id}`),
                            ),
                        )
                        for (const id of expired) delete manifest[id]
                        const empty = Object.keys(manifest).length === 0
                        await (empty
                            ? storage.removeItem(manifestKey)
                            : storage.setItem(manifestKey, { partitions: manifest, v: 5 }))
                        return { count: expired.length, empty, hash }
                    }),
            )
            const emptied = removed.filter(({ empty }) => empty)
            if (emptied.length > 0) {
                for (const { hash } of emptied) delete root[hash]
                await (Object.keys(root).length === 0
                    ? storage.removeItem(rootKey)
                    : storage.setItem(rootKey, { targets: root, v: 5 }))
            }
            const deleted = removed.reduce((total, { count }) => total + count, 0)
            span.setAttribute('insight.history.deleted', deleted)
            return { deleted }
        })
    }

    return {
        controller: { expire, sync },
        wrap(adapter) {
            if (!adapters.includes(adapter)) return undefined
            const materializer = adapter.definition.materialize!
            return async (query, execution) => {
                const range = materializer.range(query)
                if (!range) return execute(adapter, query, execution)
                const resolved = resolvedTargets.get(adapter) ?? (await target(adapter))
                return answer(resolved, query, range, execution)
            }
        },
    }
}

const noopSpan: InstrumentationSpan = { recordException() {}, setAttribute() {} }

const included = (info: TargetInfo, names: HistorySelection): boolean =>
    (!names.scopes || names.scopes.includes(info.scope)) &&
    (!names.capabilities || names.capabilities.includes(info.capability))

const execute = async (
    adapter: RuntimeAdapter,
    query: unknown,
    context: AdapterExecutionContext,
): Promise<NativeResult> => adapter.definition.execute(query, context)

const withSource = (result: NativeResult, source: 'live'): NativeResult => ({
    ...result,
    quality: { ...result.quality, source },
})

const createTarget = async (adapter: RuntimeAdapter): Promise<Target> => {
    const materializer = adapter.definition.materialize!
    const identity = JSON.stringify([
        adapter.scope,
        adapter.definition.contract.name,
        adapter.id,
        materializer.signature,
    ])
    const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(identity))
    return { adapter, hash: toHex(new Uint8Array(digest, 0, 16)), materializer }
}

/** Hour History is partitioned by day and day History by month, in the capture time zone. */
const partitionsFor = (
    hash: string,
    materializer: Materializer,
    range: TimeRange,
): Partition[] | undefined => {
    const unit: CalendarUnit = materializer.grain === 'hour' ? 'day' : 'month'
    const to = Date.parse(range.to)
    const partitions: Partition[] = []
    let start = floorZoned(Date.parse(range.from), unit, materializer.timezone)
    while (start < to) {
        if (partitions.length === maximumPartitions) return undefined
        const end = nextZoned(start, unit, materializer.timezone)
        if (end <= start) throw invalidConfiguration('History cannot partition this time zone')
        const fromIso = iso(start)
        const id = compact(fromIso)
        partitions.push({ end, fromIso, id, key: `${prefix}:${hash}:${id}`, start })
        start = end
    }
    return partitions
}

const partitionDocument = (value: unknown, partition: Partition): LoadedPartition | undefined => {
    if (value === null || value === undefined) return undefined
    if (
        !isRecord(value) ||
        value.v !== 5 ||
        value.from !== partition.fromIso ||
        typeof value.to !== 'string' ||
        typeof value.observedAt !== 'string' ||
        !Object.hasOwn(value, 'payload') ||
        (value.quality !== undefined && !isRecord(value.quality))
    ) {
        throw corrupt(partition.key)
    }
    const toMs = Date.parse(value.to)
    if (!(toMs > partition.start && toMs <= partition.end)) throw corrupt(partition.key)
    // The stored document shape is validated above.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return { document: value as unknown as PartitionDocument, toMs }
}

const partitionManifest = (value: unknown): Record<string, string> => {
    if (value === null || value === undefined) return {}
    if (!isRecord(value) || value.v !== 5 || !isStringRecord(value.partitions)) {
        throw corrupt('partition manifest')
    }
    return { ...value.partitions }
}

const isStringRecord = (value: unknown): value is Record<string, string> =>
    isRecord(value) && Object.values(value).every((item) => typeof item === 'string')

const targetManifest = (value: unknown): Record<string, TargetInfo> => {
    if (value === null || value === undefined) return {}
    if (
        !isRecord(value) ||
        value.v !== 5 ||
        !isRecord(value.targets) ||
        !Object.values(value.targets).every(
            (info) =>
                isRecord(info) &&
                typeof info.adapter === 'string' &&
                typeof info.capability === 'string' &&
                typeof info.scope === 'string',
        )
    ) {
        throw corrupt(rootKey)
    }
    // Each target entry is validated above.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return { ...(value.targets as Record<string, TargetInfo>) }
}

/** A Provider's `meta.freshness.provisionalFrom` ends the stable range at its bucket. */
const provisionalLimit = (result: NativeResult, materializer: Materializer): number => {
    const freshness = isRecord(result.meta) ? result.meta.freshness : undefined
    const provisionalFrom = isRecord(freshness) ? freshness.provisionalFrom : undefined
    if (provisionalFrom === undefined) return Number.POSITIVE_INFINITY
    const time = Date.parse(normalizeTimestamp(provisionalFrom, 'Provisional time'))
    return floorZoned(time, materializer.grain, materializer.timezone)
}

const validateMaterializer = (adapter: RuntimeAdapter, materializer: Materializer): void => {
    if (
        (materializer.grain !== 'day' && materializer.grain !== 'hour') ||
        typeof materializer.timezone !== 'string' ||
        !isTimeZone(materializer.timezone) ||
        typeof materializer.signature !== 'string' ||
        typeof materializer.capture !== 'function' ||
        typeof materializer.range !== 'function' ||
        typeof materializer.restore !== 'function' ||
        typeof materializer.store !== 'function'
    ) {
        throw invalidConfiguration(`Adapter "${adapter.id}" has an invalid History materializer`)
    }
}

const select = (
    adapters: readonly RuntimeAdapter[],
    selection: HistorySelection,
    invalid: (message: string) => InsightError,
): RuntimeAdapter[] => {
    if (selection.scopes?.length === 0 || selection.capabilities?.length === 0) {
        throw invalid('History selections cannot be empty')
    }
    for (const scope of selection.scopes ?? []) {
        if (!adapters.some((adapter) => adapter.scope === scope)) {
            throw new InsightError('SOURCE_NOT_FOUND', `No History adapter is in Scope "${scope}"`)
        }
    }
    for (const capability of selection.capabilities ?? []) {
        if (!adapters.some((adapter) => adapter.definition.contract.name === capability)) {
            throw new InsightError(
                'CAPABILITY_UNAVAILABLE',
                `Capability "${capability}" has no History adapter`,
            )
        }
    }
    return adapters.filter(
        (adapter) =>
            (!selection.scopes || selection.scopes.includes(adapter.scope)) &&
            (!selection.capabilities ||
                selection.capabilities.includes(adapter.definition.contract.name)),
    )
}

const callSelection = (input: Record<string, unknown>): HistorySelection =>
    selectionOf(input, invalidQuery)

const selectionOf = (
    input: { capabilities?: unknown; scopes?: unknown },
    invalid: (message: string) => InsightError,
): HistorySelection => {
    const names = (value: unknown, name: string): readonly string[] | undefined => {
        if (value === undefined) return undefined
        if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
            throw invalid(`History ${name} must be a string array`)
        }
        return [...new Set<string>(value)]
    }
    const scopes = names(input.scopes, 'scopes')
    const capabilities = names(input.capabilities, 'capabilities')
    return { ...(scopes ? { scopes } : {}), ...(capabilities ? { capabilities } : {}) }
}

const requireOptions = (value: unknown, name: string): Record<string, unknown> => {
    if (!isRecord(value)) throw invalidQuery(`${name} options must be an object`)
    return value
}

const requireStorage = (options: HistoryOptions): HistoryStorage => {
    const storage: unknown = isRecord(options) ? options.storage : undefined
    if (
        !isRecord(storage) ||
        typeof storage.getItem !== 'function' ||
        typeof storage.setItem !== 'function' ||
        typeof storage.removeItem !== 'function' ||
        (storage.getItems !== undefined && typeof storage.getItems !== 'function')
    ) {
        throw invalidConfiguration('History storage must provide getItem, setItem, and removeItem')
    }
    return options.storage
}

const corrupt = (key: string) =>
    new InsightError('HISTORY_CORRUPT', `History contains an invalid document: ${key}`)

const iso = (time: number): string => new Date(time).toISOString()
const isoRange = (from: number, to: number): TimeRange => ({ from: iso(from), to: iso(to) })

/** `2026-11-01T07:00:00.000Z` becomes `20261101T070000Z`, a key segment every KV store accepts. */
const compact = (isoTime: string): string =>
    isoTime.length === 24
        ? `${isoTime.slice(0, 4)}${isoTime.slice(5, 7)}${isoTime.slice(8, 13)}${isoTime.slice(14, 16)}${isoTime.slice(17, 19)}Z`
        : isoTime
              .replaceAll('-', '')
              .replaceAll(':', '')
              .replace(/\.\d{3}Z$/, 'Z')
