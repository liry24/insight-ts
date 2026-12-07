import {
    historyCorrupt,
    historyUnavailable,
    invalidConfiguration,
    invalidQuery,
    unknownScope,
    type InsightError,
} from '../core/errors.ts'
import { mergeQuality } from '../core/quality.ts'
import type {
    AdapterExecutionResult,
    HistoryGrain,
    NormalizedMetricQuery,
    QueryQuality,
} from '../core/schema.ts'
import { isRecord, textEncoder, toHex } from '../core/shared.ts'
import { normalizeTimeRange, normalizeTimestamp, type TimeRange } from '../core/time.ts'
import type { InsightPlugin, PluginAdapter, PluginContext, ResolveRequest } from '../core/types.ts'
import { floorZoned, nextZoned } from '../core/zoned.ts'
import { materializerFor, type HistoryPart, type Materializer } from './materialize.ts'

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

/** Limit History to some Scopes or adapters. Omitted lists select everything. */
export interface HistorySelection {
    /** Adapter ids, such as `cloudflare-web-analytics.webAnalytics`. */
    adapters?: readonly string[]
    scopes?: readonly string[]
}

/** The options of `historyPlugin`. */
export interface HistoryPluginOptions extends HistorySelection {
    /**
     * Bucket sizes to store. Every selected adapter must be able to capture each of them; select
     * adapters to store hours for only some. Defaults to `['day']`.
     */
    grains?: readonly HistoryGrain[]
    storage: HistoryStorage
}

/** `insight.history`. */
export interface HistoryController {
    /** Delete stored partitions that end at or before `before`. */
    expire(options: { before: string } & HistorySelection): Promise<{ deleted: number }>
    /**
     * Capture every stable partition that overlaps `range` and is not stored yet. Data the
     * Provider may still revise, after `meta.freshness.provisionalFrom`, is never stored.
     */
    sync(
        options: { range: TimeRange } & HistorySelection,
    ): Promise<{ fetched: number; skipped: number }>
}

/**
 * Store additive Metrics in a key-value store and answer queries from it. A query is answered from
 * History when stored partitions cover its range from the start; only the uncovered end of the
 * range runs live. A query whose stored data has a gap in the middle runs live entirely. With
 * `source: 'history'`, a query History cannot answer completely fails with `INSIGHT_H4002`.
 *
 * @example
 * ```ts
 * createInsight({ plugins: [historyPlugin({ storage, grains: ['day', 'hour'] })], scopes })
 * ```
 */
export const historyPlugin = (
    options: HistoryPluginOptions,
): InsightPlugin<'history', HistoryController> => ({
    name: 'history',
    setup(context) {
        const storage = requireStorage(options)
        const grains = grainsOf(options.grains)
        const configured = selectionOf(options, context.adapters, invalidConfiguration)
        const targets = new Map<PluginAdapter, Target[]>()
        for (const adapter of context.adapters) {
            const capability = adapter.definition.history
            if (!capability || !selects(configured, adapter.scope, adapter.id)) continue
            const missing = grains.find((grain) => !capability.grains.includes(grain))
            if (missing) {
                throw invalidConfiguration(
                    `Adapter "${adapter.id}" cannot store "${missing}" History; it captures ${capability.grains.map((grain) => `"${grain}"`).join(', ')}`,
                )
            }
            targets.set(
                adapter,
                grains.map((grain) => new Target(adapter, materializerFor(adapter, grain))),
            )
        }
        const history = new History(storage, context, configured, targets)
        for (const [adapter, list] of targets) {
            context.serve(adapter, (query, request) => history.resolve(list, query, request))
        }
        const controller: HistoryController = Object.freeze({
            expire: (input: Parameters<HistoryController['expire']>[0]) => history.expire(input),
            sync: (input: Parameters<HistoryController['sync']>[0]) => history.sync(input),
        })
        return {
            controller,
            describe: () => ({
                adapters: [...targets.keys()].map((adapter) => adapter.id),
                grains: [...grains],
            }),
        }
    },
})

const prefix = 'history:v5'
const rootKey = `${prefix}:targets`
const maximumPartitions = 1000
/**
 * The capability name in target identities. Metrics are the only capability, and the name keeps
 * target hashes, and so stored History, stable.
 */
const capability = 'metrics'
/** Coarser grains answer with fewer stored rows, so they are tried first. */
const grainPreference: readonly HistoryGrain[] = ['day', 'hour']

class Target {
    hash: Promise<string> | undefined
    constructor(
        readonly adapter: PluginAdapter,
        readonly materializer: Materializer,
    ) {}

    /** The storage namespace of this adapter and grain. */
    key(): Promise<string> {
        this.hash ??= (async () => {
            const identity = JSON.stringify([
                this.adapter.scope,
                capability,
                this.adapter.id,
                this.materializer.signature,
            ])
            const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(identity))
            return toHex(new Uint8Array(digest, 0, 16))
        })()
        return this.hash
    }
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

/** A type alias, not an interface, so `storedDocument` can check it as a record. */
type PartitionDocument = {
    from: string
    observedAt: string
    payload: unknown
    quality?: QueryQuality
    to: string
    v: 5
}
type ManifestDocument = { partitions: Record<string, string> }
type RootDocument = { targets: Record<string, TargetInfo> }

interface LoadedPartition {
    document: PartitionDocument
    toMs: number
}

class History {
    constructor(
        private readonly storage: HistoryStorage,
        private readonly context: PluginContext,
        private readonly configured: HistorySelection,
        private readonly targets: ReadonlyMap<PluginAdapter, readonly Target[]>,
    ) {}

    async resolve(
        targets: readonly Target[],
        query: NormalizedMetricQuery,
        request: ResolveRequest,
    ): Promise<AdapterExecutionResult> {
        const target = targets.find((item) => item.materializer.answers(query))
        if (target) return this.answer(target, query, request)
        if (request.source === 'history') {
            throw historyUnavailable(
                `History of adapter "${targets[0]!.adapter.id}" cannot answer this query; it needs bucket-aligned time, captured Metrics and dimensions, no where, and no orderBy`,
            )
        }
        return this.live(targets[0]!.adapter, query, request)
    }

    private async live(
        adapter: PluginAdapter,
        query: NormalizedMetricQuery,
        request: ResolveRequest,
    ): Promise<AdapterExecutionResult> {
        const result = await this.context.execute(adapter, query, signalOf(request))
        return { ...result, quality: { ...result.quality, source: 'live' } }
    }

    /** History answers a contiguous stored prefix of the range; the rest is one live tail. */
    private async answer(
        target: Target,
        query: NormalizedMetricQuery,
        request: ResolveRequest,
    ): Promise<AdapterExecutionResult> {
        const { adapter, materializer } = target
        const range = query.time
        const partitions = partitionsFor(await target.key(), materializer, range)
        if (!partitions) {
            if (request.source === 'history') {
                throw historyUnavailable(
                    `History reads at most ${maximumPartitions} partitions per query`,
                )
            }
            return this.live(adapter, query, request)
        }
        const documents = await this.read(partitions)
        const from = Date.parse(range.from)
        const to = Date.parse(range.to)
        const stored: HistoryPart[] = []
        let cursor = from
        let index = 0
        for (; index < partitions.length; index += 1) {
            const partition = partitions[index]!
            const loaded = documents.get(partition.key)
            if (!loaded || Math.max(from, partition.start) > cursor) break
            const end = Math.min(to, loaded.toMs)
            if (end > cursor) {
                stored.push({
                    payload: loaded.document.payload,
                    ...(loaded.document.quality ? { quality: loaded.document.quality } : {}),
                    range: {
                        from: cursor === partition.start ? partition.fromIso : iso(cursor),
                        to: end === loaded.toMs ? loaded.document.to : iso(end),
                    },
                })
                cursor = end
            }
            if (loaded.toMs < partition.end) {
                index += 1
                break
            }
        }
        // Stored data after the prefix means a gap in the middle of the range.
        const gap = cursor < to && partitions.slice(index).some(({ key }) => documents.has(key))
        if (cursor < to && request.source === 'history') {
            throw historyUnavailable(
                stored.length === 0
                    ? `History has no data for adapter "${adapter.id}" from ${range.from}; sync the range first`
                    : `History of adapter "${adapter.id}" covers ${range.from} to ${iso(cursor)}; sync the rest of the range first`,
            )
        }
        if (stored.length === 0 || gap) return this.live(adapter, query, request)
        const parts = [...stored]
        if (cursor < to) {
            const tail = { from: iso(cursor), to: range.to }
            const result = await this.context.execute(
                adapter,
                materializer.capture(tail),
                signalOf(request),
            )
            parts.push({
                ...(result.meta ? { meta: result.meta } : {}),
                payload: materializer.store(result),
                ...(result.quality ? { quality: result.quality } : {}),
                range: tail,
            })
        }
        const restored = materializer.restore(query, parts)
        return {
            ...restored,
            quality: {
                ...mergeQuality([restored.quality, ...parts.map((part) => part.quality)]),
                source: cursor < to ? 'mixed' : 'history',
            },
        }
    }

    private async read(partitions: readonly Partition[]): Promise<Map<string, LoadedPartition>> {
        const keys = partitions.map(({ key }) => key)
        let values: readonly unknown[]
        if (this.storage.getItems) {
            const items = new Map(
                (await this.storage.getItems(keys)).map(({ key, value }) => [key, value]),
            )
            values = keys.map((key) => items.get(key))
        } else {
            values = await Promise.all(keys.map(async (key) => this.storage.getItem(key)))
        }
        const documents = new Map<string, LoadedPartition>()
        for (const [index, partition] of partitions.entries()) {
            const document = storedDocument(
                values[index],
                partition.key,
                (value): value is PartitionDocument =>
                    value.from === partition.fromIso &&
                    typeof value.to === 'string' &&
                    Date.parse(value.to) > partition.start &&
                    Date.parse(value.to) <= partition.end &&
                    typeof value.observedAt === 'string' &&
                    Object.hasOwn(value, 'payload') &&
                    (value.quality === undefined || isRecord(value.quality)),
            )
            if (document) documents.set(partition.key, { document, toMs: Date.parse(document.to) })
        }
        return documents
    }

    private async syncTarget(
        target: Target,
        range: TimeRange,
        now: number,
    ): Promise<{ fetched: number; skipped: number }> {
        const { adapter, materializer } = target
        const hash = await target.key()
        const partitions = partitionsFor(hash, materializer, range)
        if (!partitions) {
            throw invalidQuery(`History sync range spans more than ${maximumPartitions} partitions`)
        }
        const stableLimit = floorZoned(now, materializer.grain, materializer.timezone)
        const documents = await this.read(partitions)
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
                const result = await this.context.execute(
                    adapter,
                    materializer.capture({ from: partition.fromIso, to: iso(end) }),
                )
                fetched += 1
                const stableEnd = Math.min(end, provisionalLimit(result, materializer))
                if (stableEnd <= storedEnd) return
                const document: PartitionDocument = {
                    from: partition.fromIso,
                    observedAt,
                    payload: materializer.store(result),
                    ...(result.quality ? { quality: result.quality } : {}),
                    to: iso(stableEnd),
                    v: 5,
                }
                await this.storage.setItem(partition.key, document)
                documents.set(partition.key, { document, toMs: stableEnd })
            }),
        )
        // Record every stored partition, including ones an earlier interrupted sync wrote.
        const manifestKey = `${prefix}:${hash}:partitions`
        const manifest = await this.manifest(manifestKey)
        let changed = false
        for (const partition of partitions) {
            if (!documents.has(partition.key)) continue
            const end = iso(partition.end)
            if (manifest[partition.id] !== end) {
                manifest[partition.id] = end
                changed = true
            }
        }
        if (changed) await this.storage.setItem(manifestKey, { partitions: manifest, v: 5 })
        const failure = settled.find((result) => result.status === 'rejected')
        if (failure) throw failure.reason
        return { fetched, skipped }
    }

    async sync(
        options: { range: TimeRange } & HistorySelection,
    ): Promise<{ fetched: number; skipped: number }> {
        const input = requireOptions(options, 'History sync')
        // `range` is checked as an object by normalizeTimeRange.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        const range = normalizeTimeRange(input.range as TimeRange)
        const selection = selectionOf(input, [...this.targets.keys()], invalidQuery)
        const selected = [...this.targets]
            .filter(([adapter]) => selects(selection, adapter.scope, adapter.id))
            .flatMap(([, targets]) => targets)
        const now = this.context.now().getTime()
        const results = await Promise.allSettled(
            selected.map((target) => this.syncTarget(target, range, now)),
        )
        const root = await this.root()
        const hashes = await Promise.all(selected.map((target) => target.key()))
        let registered = false
        for (const [index, target] of selected.entries()) {
            const hash = hashes[index]!
            if (Object.hasOwn(root, hash)) continue
            root[hash] = { adapter: target.adapter.id, capability, scope: target.adapter.scope }
            registered = true
        }
        if (registered) await this.storage.setItem(rootKey, { targets: root, v: 5 })
        const total = { fetched: 0, skipped: 0 }
        for (const result of results) {
            if (result.status === 'rejected') throw result.reason
            total.fetched += result.value.fetched
            total.skipped += result.value.skipped
        }
        return total
    }

    async expire(options: { before: string } & HistorySelection): Promise<{ deleted: number }> {
        const input = requireOptions(options, 'History expire')
        const before = Date.parse(normalizeTimestamp(input.before, 'History expire before'))
        const selection = selectionOf(input, [...this.targets.keys()], invalidQuery)
        const root = await this.root()
        const removed = await Promise.all(
            Object.entries(root)
                .filter(
                    ([, info]) =>
                        selects(this.configured, info.scope, info.adapter) &&
                        selects(selection, info.scope, info.adapter),
                )
                .map(async ([hash]) => {
                    const manifestKey = `${prefix}:${hash}:partitions`
                    const manifest = await this.manifest(manifestKey)
                    const expired = Object.keys(manifest).filter(
                        (id) => Date.parse(manifest[id]!) <= before,
                    )
                    if (expired.length === 0) return { count: 0, empty: false, hash }
                    await Promise.all(
                        expired.map(async (id) =>
                            this.storage.removeItem(`${prefix}:${hash}:${id}`),
                        ),
                    )
                    for (const id of expired) delete manifest[id]
                    const empty = Object.keys(manifest).length === 0
                    await (empty
                        ? this.storage.removeItem(manifestKey)
                        : this.storage.setItem(manifestKey, { partitions: manifest, v: 5 }))
                    return { count: expired.length, empty, hash }
                }),
        )
        const emptied = removed.filter(({ empty }) => empty)
        if (emptied.length > 0) {
            for (const { hash } of emptied) delete root[hash]
            await (Object.keys(root).length === 0
                ? this.storage.removeItem(rootKey)
                : this.storage.setItem(rootKey, { targets: root, v: 5 }))
        }
        return { deleted: removed.reduce((total, { count }) => total + count, 0) }
    }

    /** The stored partitions of one target, by partition id: a copy the caller may change. */
    private async manifest(key: string): Promise<Record<string, string>> {
        const document = storedDocument(
            await this.storage.getItem(key),
            key,
            (value): value is ManifestDocument =>
                isRecord(value.partitions) &&
                Object.values(value.partitions).every((end) => typeof end === 'string'),
        )
        return { ...document?.partitions }
    }

    /** Every target History has stored, by hash: a copy the caller may change. */
    private async root(): Promise<Record<string, TargetInfo>> {
        const document = storedDocument(
            await this.storage.getItem(rootKey),
            rootKey,
            (value): value is RootDocument =>
                isRecord(value.targets) &&
                Object.values(value.targets).every(
                    (info) =>
                        isRecord(info) &&
                        typeof info.adapter === 'string' &&
                        typeof info.capability === 'string' &&
                        typeof info.scope === 'string',
                ),
        )
        return { ...document?.targets }
    }
}

/**
 * A stored History document, or `undefined` when the key is empty. Any other value that is not a
 * version 5 document `valid` accepts fails with `INSIGHT_H4001`.
 */
const storedDocument = <TDocument extends Record<string, unknown>>(
    value: unknown,
    location: string,
    valid: (value: Record<string, unknown>) => value is TDocument,
): TDocument | undefined => {
    if (value === null || value === undefined) return undefined
    if (!isRecord(value) || value.v !== 5 || !valid(value)) throw historyCorrupt(location)
    return value
}

const signalOf = (request: ResolveRequest): { signal?: AbortSignal } =>
    request.signal ? { signal: request.signal } : {}

/** Hour History is partitioned by day and day History by month, in the capture time zone. */
const partitionsFor = (
    hash: string,
    materializer: Materializer,
    range: TimeRange,
): Partition[] | undefined => {
    const unit = materializer.grain === 'hour' ? 'day' : 'month'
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

/** A Provider's `meta.freshness.provisionalFrom` ends the stable range at its bucket. */
const provisionalLimit = (result: AdapterExecutionResult, materializer: Materializer): number => {
    const provisionalFrom: unknown = result.meta?.freshness?.provisionalFrom
    if (provisionalFrom === undefined) return Number.POSITIVE_INFINITY
    const time = Date.parse(normalizeTimestamp(provisionalFrom, 'Provisional time'))
    return floorZoned(time, materializer.grain, materializer.timezone)
}

const grainsOf = (value: unknown): readonly HistoryGrain[] => {
    if (value === undefined) return ['day']
    if (
        !Array.isArray(value) ||
        value.length === 0 ||
        !value.every((grain) => grain === 'day' || grain === 'hour')
    ) {
        throw invalidConfiguration('historyPlugin grains must list "day", "hour", or both')
    }
    return grainPreference.filter((grain) => value.includes(grain))
}

/**
 * Read a selection and check its names against `adapters`: an unknown Scope fails with
 * `INSIGHT_C1003`; an unknown adapter, an adapter without History, or an empty list with `invalid`.
 */
const selectionOf = (
    input: { adapters?: unknown; scopes?: unknown },
    adapters: readonly PluginAdapter[],
    invalid: (message: string) => InsightError,
): HistorySelection => {
    const names = (value: unknown, name: string): readonly string[] | undefined => {
        if (value === undefined) return undefined
        if (
            !Array.isArray(value) ||
            value.length === 0 ||
            !value.every((item) => typeof item === 'string')
        ) {
            throw invalid(`History ${name} must be a non-empty string array`)
        }
        return [...new Set<string>(value)]
    }
    const scopes = names(input.scopes, 'scopes')
    const ids = names(input.adapters, 'adapters')
    const known = [...new Set(adapters.map((adapter) => adapter.scope))]
    for (const scope of scopes ?? []) {
        if (!known.includes(scope)) throw unknownScope(scope, known)
    }
    for (const id of ids ?? []) {
        const adapter = adapters.find((item) => item.id === id)
        if (!adapter) throw invalid(`Unknown History adapter "${id}"`)
        if (!adapter.definition.history) throw invalid(`Adapter "${id}" does not support History`)
    }
    return { ...(ids ? { adapters: ids } : {}), ...(scopes ? { scopes } : {}) }
}

const selects = (selection: HistorySelection, scope: string, adapter: string): boolean =>
    (!selection.scopes || selection.scopes.includes(scope)) &&
    (!selection.adapters || selection.adapters.includes(adapter))

const requireOptions = (value: unknown, name: string): Record<string, unknown> => {
    if (!isRecord(value)) throw invalidQuery(`${name} options must be an object`)
    return value
}

const requireStorage = (options: HistoryPluginOptions): HistoryStorage => {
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

const iso = (time: number): string => new Date(time).toISOString()

/** `2026-11-01T07:00:00.000Z` becomes `20261101T070000Z`, a key segment every KV store accepts. */
const compact = (isoTime: string): string =>
    isoTime.length === 24
        ? `${isoTime.slice(0, 4)}${isoTime.slice(5, 7)}${isoTime.slice(8, 13)}${isoTime.slice(14, 16)}${isoTime.slice(17, 19)}Z`
        : isoTime
              .replaceAll('-', '')
              .replaceAll(':', '')
              .replace(/\.\d{3}Z$/, 'Z')
