import type { ProviderDefinition } from './schema.ts'
import type { CreateInsightOptions, InsightPlugin } from './types.ts'

/**
 * Define the options for `createInsight`. A function runs on first use, inside the server runtime,
 * so it can read runtime configuration and secrets. The function must be synchronous: it returns
 * the options, not a `Promise` of them; resolve asynchronous secrets inside Provider callbacks such
 * as `getAccessToken`.
 *
 * @example
 * ```ts
 * export default defineInsightConfig(() => ({
 *   scopes: { web: cloudflareWebAnalytics({ siteTag: useRuntimeConfig().siteTag }) },
 * }))
 * ```
 */
export function defineInsightConfig<const TConfig extends CreateInsightOptions>(
    config: () => TConfig,
): () => TConfig
export function defineInsightConfig<const TConfig extends CreateInsightOptions>(
    config: TConfig,
): TConfig
export function defineInsightConfig(config: unknown): unknown {
    return config
}

/** The options a config module defines, whether it exports them or a function returning them. */
export type InsightConfigOptions<TConfig> = TConfig extends () => infer TOptions
    ? TOptions
    : TConfig

/** Define a custom Provider. The object is returned unchanged, with its literal types kept. */
export const defineProvider = <const TProvider extends ProviderDefinition>(
    provider: TProvider,
): TProvider => provider

/**
 * Define a plugin. The object is returned unchanged; its name and controller type reach
 * `insight.<name>`.
 */
export const definePlugin = <const TName extends string, TController = undefined>(
    plugin: InsightPlugin<TName, TController>,
): InsightPlugin<TName, TController> => plugin
