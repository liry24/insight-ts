import type { CreateInsightOptions, ProviderDefinition } from './types.ts'

/**
 * Define the options an integration such as the Nuxt module passes to `createInsight`. A function
 * runs on first use, inside the server runtime, so it can read runtime configuration and secrets.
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

export const defineProvider = <const TProvider extends ProviderDefinition>(
    provider: TProvider,
): TProvider => provider
