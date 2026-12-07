import { defineConfig } from 'tsdown'

export default defineConfig({
    attw: {
        level: 'error',
        profile: 'esm-only',
    },
    clean: true,
    deps: {
        onlyImport: ['@opentelemetry/api', 'node:path', 'nostics', 'nuxt'],
    },
    dts: true,
    entry: {
        browser: 'src/integrations/browser/index.ts',
        cloudflare: 'src/providers/cloudflare/index.ts',
        diagnostics: 'src/diagnostics/index.ts',
        events: 'src/events/index.ts',
        'google-search-console': 'src/providers/google-search-console/index.ts',
        history: 'src/history/index.ts',
        index: 'src/core/index.ts',
        metrics: 'src/metrics/index.ts',
        nuxt: 'src/integrations/nuxt/index.ts',
        opentelemetry: 'src/integrations/opentelemetry/index.ts',
    },
    exports: false,
    format: ['esm'],
    platform: 'neutral',
    publint: true,
    sourcemap: false,
})
