const publicUrl = 'https://insight.liria.me'

export default defineNuxtConfig({
    future: { compatibilityVersion: 5 },

    extends: ['docus'],

    experimental: {
        nitroAutoImports: true,
    },

    nitro: {
        preset: 'cloudflare_module',
        cloudflare: {
            wrangler: {
                name: 'insight-ts-docs',
                assets: {
                    binding: 'ASSETS',
                    directory: '.output/public',
                },
                d1_databases: [
                    {
                        binding: 'DB',
                        database_id: 'fd0685ee-5b62-44a6-9a48-593cf36a9f9d',
                        database_name: 'liria-analytics-docs-content',
                    },
                ],
                kv_namespaces: [
                    {
                        binding: 'KV',
                        id: 'b36b3cdf83f2499a890d457214d13553',
                    },
                ],
                observability: {
                    enabled: true,
                },
                routes: [
                    {
                        pattern: 'insight.liria.me',
                        custom_domain: true,
                    },
                ],
            },
        },
        compressPublicAssets: true,
        storage: {
            cache: {
                driver: 'cloudflare-kv-binding',
                binding: 'KV',
                base: 'cache',
            },
        },
        devStorage: {
            cache: {
                driver: 'null',
            },
        },
    },

    routeRules: {
        '/**': { headers: { 'Cache-Control': 'no-store' } },
        '/api': { redirect: '/reference/api' },
    },

    // Docus generates /llms.txt and /llms-full.txt from content; the notes guide coding agents.
    llms: {
        domain: publicUrl,
        title: 'Insight.ts',
        description:
            'Runtime-neutral TypeScript SDK for typed Metric queries across Providers (Cloudflare, Google Search Console, custom adapters), with explicit quality metadata, INSIGHT_* diagnostics, validated events, and History.',
        full: {
            title: 'Insight.ts documentation',
            description: 'The complete Insight.ts documentation as one file.',
        },
        notes: [
            'insight.query({ select, time, ... }) is the only data method; scoped clients use insight.scopes.<name>.query(). One query reads Metrics of one adapter.',
            'Timestamps need an explicit offset (2026-08-01T00:00:00Z); time: { last: "7d", grain: "day" } resolves relative ranges.',
            'insight.describe() returns every Metric, dimension, operator, and History capability as JSON without I/O. In Nuxt development, GET /api/_insight/describe serves it.',
            'Errors have stable INSIGHT_* codes with a fix and an entry at https://insight.liria.me/errors#<code in lower case>.',
            'Events (insight-ts/events), History (insight-ts/history), and OpenTelemetry (insight-ts/opentelemetry) are plugins passed to createInsight({ plugins }).',
        ],
    },

    mcp: {
        enabled: false,
    },

    ogImage: {
        enabled: false,
    },

    fonts: {
        families: [
            {
                name: 'Geist',
                provider: 'google',
                preload: true,
                global: true,
                weights: [200, 300, 400, 500, 600, 700],
            },
            {
                name: 'Geist Mono',
                provider: 'google',
                preload: true,
                global: true,
                weights: [200, 400, 600],
            },
        ],
    },

    $production: {
        image: {
            provider: 'cloudflare',
            cloudflare: { baseURL: publicUrl },
        },
    },
})
