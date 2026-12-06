import { defineConfig } from 'oxlint'

export default defineConfig({
    categories: {
        correctness: 'error',
        perf: 'warn',
        suspicious: 'error',
    },
    env: {
        browser: true,
        node: true,
    },
    ignorePatterns: ['**/.nuxt/**', '**/.output/**', '**/coverage/**', '**/dist/**'],
    options: {
        typeAware: true,
    },
    plugins: ['import', 'typescript', 'unicorn', 'vitest'],
    rules: {
        'import/no-cycle': 'error',
        'no-console': 'warn',
        'typescript/no-floating-promises': 'error',
        // `Record<never, never>` deliberately names an object type without keys.
        'typescript/no-generated-empty-object-type': 'off',
    },
    overrides: [
        {
            // Logical time comes from `createInsight({ now })`, so results never depend on the host clock.
            files: ['packages/insight-ts/src/**/*.ts'],
            rules: {
                'no-restricted-properties': [
                    'error',
                    {
                        message: 'Use the client clock from the execution context instead.',
                        object: 'Date',
                        property: 'now',
                    },
                ],
            },
        },
        {
            // Type tests are compiled, not run; `void value` asks the compiler to check an expression.
            files: ['packages/insight-ts/test/types.*.ts'],
            rules: {
                'typescript/no-meaningless-void-operator': 'off',
            },
        },
    ],
})
