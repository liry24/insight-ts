import { normalizeHistoryGrains } from '../core/adapter.ts'
import {
    historyCorrupt,
    historyUnavailable,
    invalidConfiguration,
    invalidQuery,
    isInsightError,
    unknownScope,
    type InsightError,
} from '../core/errors.ts'
import { isQuality, mergeQuality } from '../core/quality.ts'
import type {
    AdapterExecutionResult,
    HistoryGrain,
    NormalizedMetricQuery,
    QueryQuality,
} from '../core/schema.ts'
import { isObject, isRecord, textEncoder, toHex } from '../core/shared.ts'
import {
    isRepresentableTime,
    normalizeTimeRange,
    normalizeTimestamp,
    parseTimestamp,
    type TimeRange,
} from '../core/time.ts'
import type { InsightPlugin, PluginAdapter, PluginContext, ResolveRequest } from '../core/types.ts'
import { floorZoned, isZonedBoundary, nextZoned } from '../core/zoned.ts'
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
        return {
            controller: Object.freeze({
                expire: (input) => history.expire(input),
                sync: (input) => history.sync(input),
            } satisfies HistoryController),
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
/** Storage operations and Provider captures one `sync` or `expire` runs at once. */
const concurrency = 8
/**
 * The capability name in target identities. Metrics are the only capability, and the name keeps
 * target hashes, and so stored History, stable.
 */
const capability = 'metrics'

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
/**
 * A target's partitions: each one's end, and the end of its stored data. A partition is complete
 * when the two match. Partitions are listed before they are written, so a crash leaves no
 * partition `expire` cannot find.
 */
type ManifestDocument = { partitions: Record<string, string>; stored?: Record<string, string> }
type RootDocument = { targets: Record<string, TargetInfo> }

interface Manifest {
    partitions: Record<string, string>
    stored: Record<string, string>
}

interface LoadedPartition {
    document: PartitionDocument
    toMs: number
}

/** Serializes work per key within this process. */
class Locks {
    private readonly tails = new Map<string, Promise<void>>()

    async run<T>(key: string, task: () => Promise<T>): Promise<T> {
        const previous = this.tails.get(key)
        let release!: () => void
        const tail = new Promise<void>((resolve) => {
            release = resolve
        })
        this.tails.set(key, tail)
        try {
            await previous
            return await task()
        } finally {
            release()
            if (this.tails.get(key) === tail) this.tails.delete(key)
        }
    }
}

class History {
    /**
     * A target's manifest and partitions are changed under its hash; the root under `rootKey`,
     * only ever while holding a target lock or none, so locks cannot deadlock.
     */
    private readonly locks = new Locks()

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
        let documents: Map<string, LoadedPartition>
        try {
            documents = await this.read(partitions, materializer)
        } catch (error) {
            // Corrupt data fails the query; a failing store only costs History its answer.
            if (isInsightError(error)) throw error
            if (request.source === 'history') {
                throw historyUnavailable(`History storage failed for adapter "${adapter.id}"`, {
                    cause: error,
                })
            }
            return this.live(adapter, query, request)
        }
        const from = Date.parse(range.from)
        const to = Date.parse(range.to)
        const parts: HistoryPart[] = []
        let cursor = from
        let index = 0
        for (; index < partitions.length; index += 1) {
            const partition = partitions[index]!
            const loaded = documents.get(partition.key)
            if (!loaded || Math.max(from, partition.start) > cursor) break
            const end = Math.min(to, loaded.toMs)
            if (end > cursor) {
                const part: HistoryPart = {
                    payload: loaded.document.payload,
                    range: {
                        from: cursor === partition.start ? partition.fromIso : iso(cursor),
                        to: end === loaded.toMs ? loaded.document.to : iso(end),
                    },
                }
                if (loaded.document.quality) part.quality = loaded.document.quality
                parts.push(part)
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
                parts.length === 0
                    ? `History has no data for adapter "${adapter.id}" from ${range.from}; sync the range first`
                    : `History of adapter "${adapter.id}" covers ${range.from} to ${iso(cursor)}; sync the rest of the range first`,
            )
        }
        if (parts.length === 0 || gap) return this.live(adapter, query, request)
        if (cursor < to) {
            const tail = { from: iso(cursor), to: range.to }
            const result = await this.context.execute(
                adapter,
                materializer.capture(tail),
                signalOf(request),
            )
            const part: HistoryPart = { payload: materializer.store(result), range: tail }
            if (result.meta) part.meta = result.meta
            if (result.quality) part.quality = result.quality
            parts.push(part)
        }
        const restored = materializer.restore(query, parts)
        restored.quality = {
            ...mergeQuality(parts.map((part) => part.quality)),
            source: cursor < to ? 'mixed' : 'history',
        }
        return restored
    }

    /** Read partition documents. Unparseable stored JSON fails with `INSIGHT_H4001`. */
    private async read(
        partitions: readonly Partition[],
        materializer: Materializer,
    ): Promise<Map<string, LoadedPartition>> {
        const documents = new Map<string, LoadedPartition>()
        if (partitions.length === 0) return documents
        const keys = partitions.map(({ key }) => key)
        let values: readonly unknown[]
        try {
            if (this.storage.getItems) {
                const items = new Map(
                    (await this.storage.getItems(keys)).map(({ key, value }) => [key, value]),
                )
                values = keys.map((key) => items.get(key))
            } else {
                values = await Promise.all(keys.map(async (key) => this.storage.getItem(key)))
            }
        } catch (error) {
            if (error instanceof SyntaxError) throw historyCorrupt(keys[0]!, { cause: error })
            throw error
        }
        const { grain, timezone } = materializer
        for (let index = 0; index < partitions.length; index += 1) {
            const partition = partitions[index]!
            let toMs = Number.NaN
            const document = storedDocument(
                values[index],
                partition.key,
                (value): value is PartitionDocument => {
                    const end = parseTimestamp(value.to)
                    if (end === undefined) return false
                    toMs = end
                    return (
                        value.from === partition.fromIso &&
                        end > partition.start &&
                        end <= partition.end &&
                        isZonedBoundary(end, grain, timezone) &&
                        parseTimestamp(value.observedAt) !== undefined &&
                        Object.hasOwn(value, 'payload') &&
                        (value.quality === undefined || isQuality(value.quality))
                    )
                },
            )
            if (document) documents.set(partition.key, { document, toMs })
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
        return this.locks.run(hash, async () => {
            const manifestKey = manifestKeyOf(hash)
            const manifest = await this.manifest(manifestKey)
            let skipped = 0
            // A complete partition needs no read: its manifest entry says so.
            const open = partitions.filter((partition) => {
                if (Math.min(partition.end, stableLimit) <= partition.start) return false
                const end = iso(partition.end)
                if (
                    manifest.stored[partition.id] !== end ||
                    manifest.partitions[partition.id] !== end
                ) {
                    return true
                }
                skipped += 1
                return false
            })
            // Keep only where each stored document ends, not its payload.
            const storedEnds = new Map<string, number>()
            for (const [key, { toMs }] of await this.read(open, materializer)) {
                storedEnds.set(key, toMs)
            }
            let changed = false
            const list = (partition: Partition, toMs: number | undefined) => {
                const end = iso(partition.end)
                if (manifest.partitions[partition.id] !== end) {
                    manifest.partitions[partition.id] = end
                    changed = true
                }
                if (toMs !== undefined && manifest.stored[partition.id] !== iso(toMs)) {
                    manifest.stored[partition.id] = iso(toMs)
                    changed = true
                }
            }
            const pending: { end: number; partition: Partition; storedEnd: number }[] = []
            for (const partition of open) {
                const end = Math.min(partition.end, stableLimit)
                const storedEnd = storedEnds.get(partition.key)
                // Record documents an earlier, interrupted sync wrote but never listed.
                if (storedEnd !== undefined) list(partition, storedEnd)
                if ((storedEnd ?? partition.start) >= end) skipped += 1
                else pending.push({ end, partition, storedEnd: storedEnd ?? partition.start })
            }
            if (pending.length > 0) {
                await this.register(hash, adapter)
                for (const { partition } of pending) list(partition, storedEnds.get(partition.key))
            }
            if (changed) await this.writeManifest(manifestKey, manifest)
            changed = false

            const observedAt = iso(now)
            let fetched = 0
            const settled = await settleAll(pending, async ({ end, partition, storedEnd }) => {
                const result = await this.context.execute(
                    adapter,
                    materializer.capture({ from: partition.fromIso, to: iso(end) }),
                )
                fetched += 1
                const stableEnd = Math.min(end, provisionalLimit(result, materializer))
                if (stableEnd <= storedEnd) return
                // Another process may have stored more since the read; stored data only grows.
                const latest = (await this.read([partition], materializer)).get(partition.key)
                if (latest && latest.toMs >= stableEnd) {
                    storedEnds.set(partition.key, latest.toMs)
                    return
                }
                const document: PartitionDocument = {
                    from: partition.fromIso,
                    observedAt,
                    // Rows after the stable end are provisional and never stored.
                    payload: materializer.store(result, stableEnd < end ? stableEnd : undefined),
                    to: iso(stableEnd),
                    v: 5,
                }
                if (result.quality) document.quality = result.quality
                await this.storage.setItem(partition.key, document)
                storedEnds.set(partition.key, stableEnd)
            })
            // Unlist what this sync listed but could not store.
            for (const { partition } of pending) {
                const toMs = storedEnds.get(partition.key)
                if (toMs !== undefined) {
                    list(partition, toMs)
                    continue
                }
                delete manifest.partitions[partition.id]
                delete manifest.stored[partition.id]
                changed = true
            }
            if (changed) {
                if (Object.keys(manifest.partitions).length === 0) {
                    await this.storage.removeItem(manifestKey)
                    await this.unregister(hash)
                } else {
                    await this.writeManifest(manifestKey, manifest)
                }
            }
            throwFirstFailure(settled)
            return { fetched, skipped }
        })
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
        const settled = await settleAll(selected, (target) => this.syncTarget(target, range, now))
        throwFirstFailure(settled)
        const total = { fetched: 0, skipped: 0 }
        for (const result of settled) {
            if (result.status !== 'fulfilled') continue
            total.fetched += result.value.fetched
            total.skipped += result.value.skipped
        }
        return total
    }

    async expire(options: { before: string } & HistorySelection): Promise<{ deleted: number }> {
        const input = requireOptions(options, 'History expire')
        const before = Date.parse(normalizeTimestamp(input.before, 'History expire before'))
        const selection = selectionOf(input, [...this.targets.keys()], invalidQuery)
        const hashes = Object.entries(await this.root())
            .filter(
                ([, info]) =>
                    selects(this.configured, info.scope, info.adapter) &&
                    selects(selection, info.scope, info.adapter),
            )
            .map(([hash]) => hash)
        const settled = await settleAll(hashes, (hash) =>
            this.locks.run(hash, async () => {
                const manifestKey = manifestKeyOf(hash)
                const manifest = await this.manifest(manifestKey)
                const expired = Object.keys(manifest.partitions).filter(
                    (id) => parseTimestamp(manifest.partitions[id])! <= before,
                )
                const removed = await settleAll(expired, (id) =>
                    Promise.resolve(this.storage.removeItem(`${prefix}:${hash}:${id}`)),
                )
                let deleted = 0
                for (let index = 0; index < expired.length; index += 1) {
                    if (removed[index]!.status !== 'fulfilled') continue
                    const id = expired[index]!
                    delete manifest.partitions[id]
                    delete manifest.stored[id]
                    deleted += 1
                }
                // A target without partitions leaves neither a manifest nor a root entry.
                if (Object.keys(manifest.partitions).length === 0) {
                    if (deleted > 0) await this.storage.removeItem(manifestKey)
                    await this.unregister(hash)
                } else if (deleted > 0) {
                    await this.writeManifest(manifestKey, manifest)
                }
                throwFirstFailure(removed)
                return deleted
            }),
        )
        throwFirstFailure(settled)
        let deleted = 0
        for (const result of settled) if (result.status === 'fulfilled') deleted += result.value
        return { deleted }
    }

    private async readItem(key: string): Promise<unknown> {
        try {
            return await this.storage.getItem(key)
        } catch (cause) {
            if (cause instanceof SyntaxError) throw historyCorrupt(key, { cause })
            throw cause
        }
    }

    /** A target's stored partitions: a copy the caller may change. */
    private async manifest(key: string): Promise<Manifest> {
        const document = storedDocument(
            await this.readItem(key),
            key,
            (value): value is ManifestDocument =>
                isTimestampRecord(value.partitions) &&
                (value.stored === undefined || isTimestampRecord(value.stored)),
        )
        return { partitions: { ...document?.partitions }, stored: { ...document?.stored } }
    }

    private writeManifest(key: string, manifest: Manifest): Promise<unknown> {
        return Promise.resolve(
            this.storage.setItem(key, {
                partitions: manifest.partitions,
                stored: manifest.stored,
                v: 5,
            }),
        )
    }

    /** Every target History has stored, by hash: a copy the caller may change. */
    private async root(): Promise<Record<string, TargetInfo>> {
        const document = storedDocument(
            await this.readItem(rootKey),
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

    /** List a target in the root before its first partition is written. */
    private register(hash: string, adapter: PluginAdapter): Promise<void> {
        return this.locks.run(rootKey, async () => {
            const root = await this.root()
            if (Object.hasOwn(root, hash)) return
            root[hash] = { adapter: adapter.id, capability, scope: adapter.scope }
            await this.storage.setItem(rootKey, { targets: root, v: 5 })
        })
    }

    private unregister(hash: string): Promise<void> {
        return this.locks.run(rootKey, async () => {
            const root = await this.root()
            if (!Object.hasOwn(root, hash)) return
            delete root[hash]
            await (Object.keys(root).length === 0
                ? this.storage.removeItem(rootKey)
                : this.storage.setItem(rootKey, { targets: root, v: 5 }))
        })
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

const isTimestampRecord = (value: unknown): value is Record<string, string> =>
    isRecord(value) && Object.values(value).every((time) => parseTimestamp(time) !== undefined)

/** Run `task` for every item, at most `concurrency` at once, and settle each. */
const settleAll = async <T, R>(
    items: readonly T[],
    task: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> => {
    const results: PromiseSettledResult<R>[] = []
    let next = 0
    const work = async () => {
        while (next < items.length) {
            const index = next
            next += 1
            try {
                // Each worker runs its items one after another; the workers run concurrently.
                // oxlint-disable-next-line no-await-in-loop
                results[index] = { status: 'fulfilled', value: await task(items[index]!) }
            } catch (reason) {
                results[index] = { reason, status: 'rejected' }
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, work))
    return results
}

const throwFirstFailure = (results: readonly PromiseSettledResult<unknown>[]): void => {
    for (const result of results) if (result.status === 'rejected') throw result.reason
}

const manifestKeyOf = (hash: string) => `${prefix}:${hash}:partitions`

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
        if (!isRepresentableTime(start) || !isRepresentableTime(end)) {
            throw invalidQuery('History partition range exceeds representable timestamp bounds')
        }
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
    const grains = value === undefined ? ['day' as const] : normalizeHistoryGrains(value)
    if (!grains) {
        throw invalidConfiguration('historyPlugin grains must list "day", "hour", or both')
    }
    return grains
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
    const selection: HistorySelection = {}
    if (ids) selection.adapters = ids
    if (scopes) selection.scopes = scopes
    return selection
}

const selects = (selection: HistorySelection, scope: string, adapter: string): boolean =>
    (!selection.scopes || selection.scopes.includes(scope)) &&
    (!selection.adapters || selection.adapters.includes(adapter))

const requireOptions = (value: unknown, name: string): Record<string, unknown> => {
    if (!isRecord(value)) throw invalidQuery(`${name} options must be an object`)
    return value
}

const requireStorage = (options: HistoryPluginOptions): HistoryStorage => {
    const storage: unknown = isObject(options) ? options.storage : undefined
    if (
        !isObject(storage) ||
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
const compact = (isoTime: string): string => isoTime.replaceAll(/[-:]|\.\d{3}/g, '')
