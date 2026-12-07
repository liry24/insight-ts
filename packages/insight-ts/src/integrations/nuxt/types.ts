import type { HistoryGrain } from '../../core/schema.ts'

/** The `insight:history:sync` Nitro task. */
export interface NuxtInsightHistorySyncOptions {
    /** A cron expression that runs the sync task on a schedule. */
    cron?: string
    /** How many days before now each scheduled sync covers. Defaults to 7. */
    days?: number
}

/** `insight.history` in `nuxt.config.ts`: which History to store, and its sync task. */
export interface NuxtInsightHistoryOptions {
    /**
     * Adapter ids to store, such as `cloudflare-web-analytics.webAnalytics`. Defaults to every
     * capable adapter.
     */
    adapters?: readonly string[]
    /** Bucket sizes to store. Defaults to `['day']`. */
    grains?: readonly HistoryGrain[]
    /** Scopes to store. Defaults to every Scope. */
    scopes?: readonly string[]
    /** The `insight:history:sync` Nitro task. `false` removes it. */
    sync?: false | NuxtInsightHistorySyncOptions
}

/** `insight` in `nuxt.config.ts`. */
export interface NuxtInsightModuleOptions {
    /**
     * The browser event relay at `/api/_insight/events` and `useInsightBrowser()`. The relay needs
     * `eventsPlugin` in `server/insight.config.ts`. `false` removes both.
     */
    browser?: boolean
    /** `historyPlugin` over the `insight` storage mount. Disabled unless set. */
    history?: false | NuxtInsightHistoryOptions
}

declare module 'nuxt/schema' {
    interface NuxtConfig {
        insight?: NuxtInsightModuleOptions
    }

    interface NuxtOptions {
        insight?: NuxtInsightModuleOptions
    }
}
