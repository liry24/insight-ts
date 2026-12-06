export interface NuxtInsightBrowserOptions {
    /** The Scope that receives browser events when the config defines `scopes`. */
    scope?: string
}

export interface NuxtInsightHistorySyncOptions {
    /** A cron expression that runs the sync task on a schedule. */
    cron?: string
    /** How many days before now each scheduled sync covers. Defaults to 7. */
    days?: number
}

export interface NuxtInsightHistoryOptions {
    capabilities?: readonly string[]
    scopes?: readonly string[]
    /** The `insight:history:sync` Nitro task. `false` removes it. */
    sync?: false | NuxtInsightHistorySyncOptions
}

export interface NuxtInsightModuleOptions {
    /** The browser event relay at `/api/_insight/events`. `false` removes it. */
    browser?: false | NuxtInsightBrowserOptions
    /** History in the `insight` storage mount. Disabled unless set. */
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
