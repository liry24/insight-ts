import { invalidConfiguration, invalidEvent, isProviderError } from '../core/errors.ts'
import type { Awaitable } from '../core/schema.ts'
import { isObject, isRecord } from '../core/shared.ts'
import type { Event, EventDefinitions, EventDestination, EventValue } from './types.ts'

export type EventProperties = Readonly<Record<string, EventValue>>
export type EventValidator = (properties: unknown) => Awaitable<EventProperties>

/** Property names that would reach a prototype when a destination copies the properties. */
const reservedProperties: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype'])
/** Issues named in one validation error. */
const maximumIssues = 5
const maximumIssueMessage = 200
/** Deliveries one batch runs at once. */
const deliveryConcurrency = 8
const noProperties: EventProperties = Object.freeze({})

export const compileEvents = (events: EventDefinitions): ReadonlyMap<string, EventValidator> => {
    if (!isRecord(events)) throw invalidConfiguration('eventsPlugin events must be an object')
    const validators = new Map<string, EventValidator>()
    for (const [name, definition] of Object.entries(events)) {
        if (name.length === 0) throw invalidConfiguration('Event names cannot be empty')
        if (definition === true) {
            validators.set(name, (properties) => {
                if (properties !== undefined && !isEmptyRecord(properties)) {
                    throw invalidEvent(`Event "${name}" does not accept properties`)
                }
                return noProperties
            })
            continue
        }
        // Read the schema once: validation must not depend on later changes to the definition.
        // Schema libraries such as Zod build schemas as class instances, so any object qualifies.
        const standard: unknown = isObject(definition) ? definition['~standard'] : undefined
        const validate = isObject(standard) ? standard.validate : undefined
        if (!isObject(standard) || standard.version !== 1 || typeof validate !== 'function') {
            throw invalidConfiguration(
                `Event "${name}" must be a Standard Schema or true for no properties`,
            )
        }
        const check = (result: unknown): EventProperties => {
            if (!isObject(result)) throw invalidEvent(`Event "${name}" schema returned no result`)
            if (Array.isArray(result.issues)) throw invalidProperties(name, result.issues)
            return flatProperties(result.value, name)
        }
        validators.set(name, (properties) => {
            // `null`, arrays, and class instances are not properties, whatever the schema accepts.
            if (properties !== undefined && !isRecord(properties)) {
                throw invalidEvent(`Event "${name}" properties must be a plain object`)
            }
            // Schemas may keep state on themselves, so `validate` keeps its `this`.
            const result: unknown = validate.call(standard, properties ?? {})
            return isThenable(result) ? Promise.resolve(result).then(check) : check(result)
        })
    }
    return validators
}

/** The schema's issues with their paths, but never the input that failed them. */
const invalidProperties = (name: string, issues: readonly unknown[]) => {
    const described = issues.slice(0, maximumIssues).map((issue) => {
        const message =
            isObject(issue) && typeof issue.message === 'string'
                ? issue.message.slice(0, maximumIssueMessage)
                : 'Invalid value'
        const path = isObject(issue) && Array.isArray(issue.path) ? pathOf(issue.path) : ''
        return path ? `${path}: ${message}` : message
    })
    if (issues.length > maximumIssues) described.push(`${issues.length - maximumIssues} more`)
    return invalidEvent(
        `Invalid properties for event "${name}"${described.length > 0 ? `: ${described.join('; ')}` : ''}`,
    )
}

const pathOf = (path: readonly unknown[]): string =>
    path
        .map((segment) => {
            const key: unknown = isObject(segment) ? segment.key : segment
            return typeof key === 'string' || typeof key === 'number' ? String(key) : '?'
        })
        .join('.')

const flatProperties = (value: unknown, name: string): EventProperties => {
    if (!isRecord(value)) throw invalidEvent(`Event "${name}" properties must be an object`)
    const copied: Record<string, EventValue> = {}
    for (const property in value) {
        if (!Object.hasOwn(value, property)) continue
        if (reservedProperties.has(property)) {
            throw invalidEvent(`Event "${name}" property "${property}" is a reserved name`)
        }
        const item = value[property]
        if (
            item !== null &&
            typeof item !== 'string' &&
            typeof item !== 'boolean' &&
            !(typeof item === 'number' && Number.isFinite(item))
        ) {
            throw invalidEvent(
                `Event "${name}" property "${property}" must be a string, finite number, boolean, or null`,
            )
        }
        copied[property] = item
    }
    return Object.freeze(copied)
}

/**
 * Deliver events to every destination: a destination with `trackBatch` receives a batch in one
 * call, and others one event per call, at most eight at once. Calls that fail with a retryable
 * `ProviderError` are retried once after a short jittered pause. One failure is thrown as is;
 * several are thrown together as an `AggregateError`, in destination order.
 */
export const deliverEvents = async (
    destinations: readonly EventDestination[],
    events: readonly Event[],
): Promise<void> => {
    const calls: (() => Awaitable<void>)[] = []
    for (const destination of destinations) {
        if (events.length > 1 && typeof destination.trackBatch === 'function') {
            calls.push(() => destination.trackBatch!(events))
        } else for (const event of events) calls.push(() => destination.track(event))
    }
    const failures = await settle(calls, calls.keys())
    const retryable = [...failures.keys()].filter((index) => {
        const error = failures.get(index)
        return isProviderError(error) && error.retryable
    })
    if (retryable.length > 0) {
        await pause(50 + Math.random() * 100)
        for (const index of retryable) failures.delete(index)
        for (const [index, error] of await settle(calls, retryable)) failures.set(index, error)
    }
    if (failures.size === 0) return
    const errors = [...failures]
        .toSorted(([left], [right]) => left - right)
        .map(([, error]) => error)
    if (errors.length === 1) throw errors[0]
    throw new AggregateError(errors, `${errors.length} event deliveries failed`)
}

/** Run the indexed calls, at most `deliveryConcurrency` at once, and collect their failures. */
const settle = async (
    calls: readonly (() => Awaitable<void>)[],
    indexes: Iterable<number>,
): Promise<Map<number, unknown>> => {
    const pending = [...indexes]
    const failures = new Map<number, unknown>()
    const work = async () => {
        for (let index = pending.shift(); index !== undefined; index = pending.shift()) {
            try {
                // Each worker runs its calls one after another; the workers run concurrently.
                // oxlint-disable-next-line no-await-in-loop
                await calls[index]!()
            } catch (error) {
                failures.set(index, error)
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(deliveryConcurrency, pending.length) }, work))
    return failures
}

const pause = (milliseconds: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, milliseconds))

const isEmptyRecord = (value: unknown): boolean =>
    isRecord(value) && Object.keys(value).length === 0

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
    isObject(value) && typeof value.then === 'function'
