import oracles from '@tanstack/eslint-plugin-oracles'
import tsParser from '@typescript-eslint/parser'

export default [
    {
        ignores: [
            '**/.nuxt/**',
            '**/.output/**',
            '**/dist/**',
            '**/fixtures/**',
            '**/node_modules/**',
        ],
    },
    {
        files: ['packages/insight-ts/src/**/*.ts'],
        languageOptions: {
            parser: tsParser,
        },
        linterOptions: {
            reportUnusedDisableDirectives: 'off',
        },
    },
    {
        files: ['packages/insight-ts/test/oracle.*.test.ts'],
        languageOptions: {
            parser: tsParser,
        },
    },
    oracles.configs.recommended,
    oracles.configs.production,
]
