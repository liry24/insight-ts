import { defineConfig } from 'tsdown'

export default defineConfig({
    attw: {
        level: 'error',
        profile: 'esm-only',
    },
    clean: true,
    deps: {
        onlyImport: ['@opentelemetry/api', 'node:path', 'nuxt'],
    },
    dts: true,
    entry: {
        browser: 'src/integrations/browser/index.ts',
        cloudflare: 'src/providers/cloudflare/index.ts',
        'google-search-console': 'src/providers/google-search-console/index.ts',
        history: 'src/history/index.ts',
        index: 'src/core/index.ts',
        logs: 'src/logs/index.ts',
        metrics: 'src/metrics/index.ts',
        nuxt: 'src/integrations/nuxt/index.ts',
        opentelemetry: 'src/integrations/opentelemetry/index.ts',
        traces: 'src/traces/index.ts',
    },
    exports: false,
    format: ['esm'],
    platform: 'neutral',
    publint: true,
    sourcemap: false,
})
