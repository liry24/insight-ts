import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import manifest from '../package.json' with { type: 'json' }

const sourceRoot = resolve(import.meta.dirname, '..', 'src').replaceAll('\\', '/')
const frameworks = /^(?:@opentelemetry|h3|nitro|nitropack|nuxt|vue)(?:\/|$)/
const nonOtelFrameworks = /^(?:h3|nitro|nitropack|nuxt|vue)(?:\/|$)/
const otelFrameworks = /^@opentelemetry(?:\/|$)/
const capabilities = ['metrics']
/** Modules built for `platform: 'neutral'`: they run in Workers, browsers, and Node alike. */
const neutralLayers = [
    'core',
    'diagnostics',
    'events',
    'history',
    'metrics',
    'providers',
    'integrations/browser',
]
const devOnly = Object.keys(manifest.devDependencies).filter(
    (name) => !Object.hasOwn(manifest.peerDependencies, name),
)

/**
 * Each layer lists the source directories and external frameworks it must not import.
 */
const layers: readonly (readonly [
    layer: string,
    blocked: readonly string[],
    blockedExternal: RegExp,
])[] = [
    [
        'diagnostics',
        ['core', 'events', 'history', 'integrations', ...capabilities, 'providers'],
        frameworks,
    ],
    ['core', [...capabilities, 'events', 'history', 'integrations', 'providers'], frameworks],
    ['metrics', ['events', 'history', 'integrations', 'providers'], frameworks],
    ['events', [...capabilities, 'history', 'integrations', 'providers'], frameworks],
    ['history', [...capabilities, 'events', 'integrations', 'providers'], frameworks],
    ['providers', ['history', 'integrations'], frameworks],
    [
        'integrations/opentelemetry',
        [
            ...capabilities,
            'events',
            'history',
            'providers',
            'integrations/browser',
            'integrations/nuxt',
        ],
        nonOtelFrameworks,
    ],
    [
        'integrations/nuxt',
        [
            ...capabilities,
            'events',
            'history',
            'providers',
            'integrations/browser',
            'integrations/opentelemetry',
        ],
        otelFrameworks,
    ],
]

describe('architecture import boundaries', () => {
    it.each(layers)(
        'keeps %s free of %j and blocked frameworks',
        async (layer, blocked, blockedExternal) => {
            const violations = await importViolations(layer, (specifier, target) =>
                target === undefined
                    ? blockedExternal.test(specifier)
                    : blocked.some((name) => within(target, `${sourceRoot}/${name}`)),
            )

            expect(violations).toEqual([])
        },
    )

    it('keeps the browser client self-contained so it bundles no server code or dependency', async () => {
        // Every import is a violation: the browser entry must stand alone.
        const violations = await importViolations('integrations/browser', () => true)

        expect(violations).toEqual([])
    })

    it('never imports the package by its own name', async () => {
        const violations = await importViolations('', (specifier) =>
            /^insight-ts(?:\/|$)/.test(specifier),
        )

        expect(violations).toEqual([])
    })

    it.each(neutralLayers)(
        'keeps %s free of Node built-ins and dev dependencies',
        async (layer) => {
            const violations = await importViolations(
                layer,
                (specifier, target) =>
                    target === undefined &&
                    (specifier.startsWith('node:') ||
                        devOnly.some(
                            (name) => specifier === name || specifier.startsWith(`${name}/`),
                        )),
            )

            expect(violations).toEqual([])
        },
    )

    it('reads every import form, and resolves directory imports without a trailing slash', () => {
        const source = [
            "import a from './a.ts'",
            "export { b } from '../history'",
            "export * from 'node:path'",
            "const c = await import('../core/shared.ts')",
            "const d = require('nuxt/kit')",
            "import type { E } from '../events/types.ts'",
        ].join('\n')

        expect(importSpecifiers(source)).toEqual([
            './a.ts',
            '../history',
            'node:path',
            '../core/shared.ts',
            'nuxt/kit',
            '../events/types.ts',
        ])
        const target = localTarget('../history', `${sourceRoot}/core/index.ts`)
        expect(target).toBe(`${sourceRoot}/history`)
        expect(within(target!, `${sourceRoot}/history`)).toBe(true)
        expect(within(`${sourceRoot}/historyExtra`, `${sourceRoot}/history`)).toBe(false)
    })
})

async function importViolations(
    layer: string,
    blocked: (specifier: string, target: string | undefined) => boolean,
): Promise<string[]> {
    const files = await sourceFiles(layer ? `${sourceRoot}/${layer}` : sourceRoot)
    const sources = await Promise.all(files.map((file) => readFile(file, 'utf8')))
    return files.flatMap((file, index) =>
        importSpecifiers(sources[index] ?? '')
            .filter((specifier) => blocked(specifier, localTarget(specifier, file)))
            .map((specifier) => `${relative(sourceRoot, file)} -> ${specifier}`),
    )
}

async function sourceFiles(directory: string): Promise<string[]> {
    const entries = await readdir(directory, { withFileTypes: true })
    const files = await Promise.all(
        entries.map((entry) => {
            const path = join(directory, entry.name).replaceAll('\\', '/')
            return entry.isDirectory() ? sourceFiles(path) : Promise.resolve([path])
        }),
    )
    return files.flat().filter((file) => file.endsWith('.ts'))
}

/** Every static import and re-export, dynamic `import()`, and `require()`, as TypeScript reads them. */
function importSpecifiers(source: string): string[] {
    return ts.preProcessFile(source, true, true).importedFiles.map(({ fileName }) => fileName)
}

function localTarget(specifier: string, file: string): string | undefined {
    if (!specifier.startsWith('.')) return undefined
    return resolve(dirname(file), specifier).replaceAll('\\', '/')
}

/** Whether `target` is the directory `base` or a file inside it. */
function within(target: string, base: string): boolean {
    return target === base || target.startsWith(`${base}/`)
}
