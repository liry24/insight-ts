import { defineConfig } from 'vitest/config'

export default defineConfig({
    test: {
        exclude: [
            '**/node_modules/**',
            '**/dist/**',
            ...(process.env.INSIGHT_LIVE === '1' ? [] : ['test/live.*.test.ts']),
        ],
        typecheck: {
            enabled: true,
            include: ['test/**/*.test-d.ts'],
            tsconfig: './tsconfig.json',
        },
    },
})
