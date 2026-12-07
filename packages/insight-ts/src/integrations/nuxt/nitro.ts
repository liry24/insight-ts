import { invalidConfiguration, missingConfiguration } from '../../core/errors.ts'
import { isObject } from '../../core/shared.ts'
import type { NuxtInsightHistoryOptions } from './types.ts'

export const syncTask = 'insight:history:sync'
/** About a hundred years of days. */
const maximumSyncDays = 36_500

/** `insight.history` with its defaults applied; `cron` is unset when the task is not scheduled. */
export interface History extends Omit<NuxtInsightHistoryOptions, 'sync'> {
    cron?: string
    days: number
    sync: boolean
}

/** The fields of a Nitro 2 or Nitro 3 config the module reads or sets. */
export interface NitroConfig {
    devStorage?: Record<string, unknown>
    experimental?: Record<string, unknown>
    kv?: Record<string, unknown>
    scheduledTasks?: Record<string, string | string[]>
    storage?: Record<string, unknown>
    tasks?: Record<string, { description?: string; handler: string }>
}

export const historyOptions = (options: NuxtInsightHistoryOptions): History => {
    const sync = options.sync === false ? undefined : (options.sync ?? {})
    const days = sync?.days ?? 7
    if (!Number.isSafeInteger(days) || days < 1 || days > maximumSyncDays) {
        throw invalidConfiguration(
            `insight.history.sync.days must be an integer from 1 to ${maximumSyncDays}`,
        )
    }
    const history: History = { days, sync: sync !== undefined }
    if (options.adapters) history.adapters = options.adapters
    if (options.grains) history.grains = options.grains
    if (options.scopes) history.scopes = options.scopes
    if (sync?.cron) history.cron = sync.cron
    return history
}

/** Check the `insight` storage mount and register the sync Task on a Nitro 2 or Nitro 3 config. */
export const configureNitro = (
    config: NitroConfig,
    {
        dev,
        history,
        nitro3,
        task,
    }: { dev: boolean; history: History; nitro3: boolean; task: string | undefined },
): void => {
    // `useKV('insight')` reads `kv` mounts on Nitro 3, and `useStorage` reads `storage` on Nitro 2.
    const mounts = nitro3
        ? [config.kv]
        : dev
          ? [config.storage, config.devStorage]
          : [config.storage]
    if (!mounts.some((mount) => isObject(mount?.insight))) {
        throw missingConfiguration(
            nitro3
                ? 'Insight History requires an "insight" storage mount: nitro.kv.insight'
                : 'Insight History requires an "insight" storage mount: nitro.storage.insight',
        )
    }
    if (!task || !history.sync) return
    config.experimental = { ...config.experimental, tasks: true }
    config.tasks = {
        ...config.tasks,
        [syncTask]: { description: 'Capture missing Insight History', handler: task },
    }
    const cron = history.cron
    if (cron) {
        const existing = config.scheduledTasks?.[cron] ?? []
        const scheduled = Array.isArray(existing) ? existing : [existing]
        // Nuxt may run the hook again for the same config, as on a dev server restart.
        if (!scheduled.includes(syncTask)) {
            config.scheduledTasks = { ...config.scheduledTasks, [cron]: [...scheduled, syncTask] }
        }
    }
}
