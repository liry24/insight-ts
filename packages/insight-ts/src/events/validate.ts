import { invalidConfiguration, invalidEvent, isProviderError } from '../core/errors.ts'
import { isRecord } from '../core/shared.ts'
import type { Event, EventDefinitions, EventDestination, EventValue } from './types.ts'

export type EventProperties = Readonly<Record<string, EventValue>>
export type EventValidator = (properties: unknown) => Promise<EventProperties>

export const compileEvents = (events: EventDefinitions): ReadonlyMap<string, EventValidator> => {
    if (!isRecord(events)) throw invalidConfiguration('eventsPlugin events must be an object')
    const validators = new Map<string, EventValidator>()
    for (const [name, definition] of Object.entries(events)) {
        if (name.length === 0) throw invalidConfiguration('Event names cannot be empty')
        if (definition === true) {
            validators.set(name, async (properties) => {
                if (properties !== undefined && !isEmptyRecord(properties)) {
                    throw invalidEvent(`Event "${name}" does not accept properties`)
                }
                return {}
            })
            continue
        }
        // Read the schema once: validation must not depend on later changes to the definition.
        const standard: unknown = isRecord(definition) ? definition['~standard'] : undefined
        const validate = isRecord(standard) ? standard.validate : undefined
        if (!isRecord(standard) || standard.version !== 1 || typeof validate !== 'function') {
            throw invalidConfiguration(
                `Event "${name}" must be a Standard Schema or true for no properties`,
            )
        }
        validators.set(name, async (properties) => {
            const result: unknown = await validate(properties ?? {})
            if (!isRecord(result)) throw invalidEvent(`Event "${name}" schema returned no result`)
            if (Array.isArray(result.issues)) {
                const issue: unknown = result.issues[0]
                const message =
                    isRecord(issue) && typeof issue.message === 'string' ? issue.message : ''
                throw invalidEvent(
                    `Invalid properties for event "${name}"${message ? `: ${message}` : ''}`,
                )
            }
            return flatProperties(result.value, name)
        })
    }
    return validators
}

const flatProperties = (value: unknown, name: string): EventProperties => {
    if (!isRecord(value)) throw invalidEvent(`Event "${name}" properties must be an object`)
    const copied: Record<string, EventValue> = {}
    for (const property in value) {
        if (!Object.hasOwn(value, property)) continue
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
        if (property === '__proto__') {
            Object.defineProperty(copied, property, {
                configurable: true,
                enumerable: true,
                value: item,
                writable: true,
            })
        } else {
            copied[property] = item
        }
    }
    return copied
}

/** Deliver one event to every destination, retrying retryable Provider failures once. */
export const deliverEvent = async (
    destinations: readonly EventDestination[],
    event: Event,
): Promise<void> => {
    const failures = new Map<EventDestination, unknown>()
    const attempt = async (destination: EventDestination): Promise<void> => {
        try {
            await destination.track(event)
            failures.delete(destination)
        } catch (error) {
            failures.set(destination, error)
        }
    }
    await Promise.all(destinations.map(attempt))
    await Promise.all(
        [...failures]
            .filter(([, error]) => isProviderError(error) && error.retryable)
            .map(([destination]) => attempt(destination)),
    )
    const [failure] = failures.values()
    if (failures.size > 0) throw failure
}

const isEmptyRecord = (value: unknown): boolean => {
    if (!isRecord(value)) return false
    for (const key in value) {
        if (Object.hasOwn(value, key)) return false
    }
    return true
}
