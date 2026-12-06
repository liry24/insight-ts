import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

const sourceRoot = resolve(import.meta.dirname, '..', 'src')
const frameworks = /^(?:@opentelemetry|h3|nitro|nitropack|nuxt|vue)(?:\/|$)/
const nonOtelFrameworks = /^(?:h3|nitro|nitropack|nuxt|vue)(?:\/|$)/
const otelFrameworks = /^@opentelemetry(?:\/|$)/
const capabilities = ['logs', 'metrics', 'traces']

/**
 * Each layer lists the source directories and external frameworks it must not import.
 */
const layers: readonly (readonly [
    layer: string,
    blocked: readonly string[],
    blockedExternal: RegExp,
])[] = [
    ['core', [...capabilities, 'history', 'integrations', 'providers'], frameworks],
    ...capabilities.map(
        (name) =>
            [
                name,
                [
                    ...capabilities.filter((other) => other !== name),
                    'history',
                    'integrations',
                    'providers',
                ],
                frameworks,
            ] as const,
    ),
    ['history', [...capabilities, 'integrations', 'providers'], frameworks],
    ['providers', ['history', 'integrations'], frameworks],
    [
        join('integrations', 'opentelemetry'),
        [
            ...capabilities,
            'history',
            'providers',
            join('integrations', 'browser'),
            join('integrations', 'nuxt'),
        ],
        nonOtelFrameworks,
    ],
    [
        join('integrations', 'nuxt'),
        [
            ...capabilities,
            'history',
            'providers',
            join('integrations', 'browser'),
            join('integrations', 'opentelemetry'),
        ],
        otelFrameworks,
    ],
]

describe('architecture import boundaries', () => {
    it.each(layers)(
        'keeps %s free of %j and blocked frameworks',
        async (layer, blocked, blockedExternal) => {
            const normalizedBlocked = blocked.map((name) => name.replaceAll('\\', '/'))
            const violations = await importViolations(layer, (specifier, target) => {
                if (target === undefined) return blockedExternal.test(specifier)
                return normalizedBlocked.some((name) =>
                    target.startsWith(`${sourceRoot}/${name}/`.replaceAll('\\', '/')),
                )
            })

            expect(violations).toEqual([])
        },
    )

    it('keeps the browser client to Core errors so it never bundles server Core', async () => {
        const errors = `${sourceRoot}/core/errors.ts`.replaceAll('\\', '/')
        const violations = await importViolations(
            join('integrations', 'browser'),
            (specifier, target) =>
                target === undefined ? frameworks.test(specifier) : target !== errors,
        )

        expect(violations).toEqual([])
    })
})

async function importViolations(
    layer: string,
    blocked: (specifier: string, target: string | undefined) => boolean,
): Promise<string[]> {
    const files = await sourceFiles(join(sourceRoot, layer))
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
            const path = join(directory, entry.name)
            return entry.isDirectory() ? sourceFiles(path) : Promise.resolve([path])
        }),
    )
    return files.flat().filter((file) => file.endsWith('.ts'))
}

function importSpecifiers(source: string): string[] {
    return [...source.matchAll(/(?:from\s+|import\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm)].map(
        (match) => match[1] ?? '',
    )
}

function localTarget(specifier: string, file: string): string | undefined {
    if (!specifier.startsWith('.')) return undefined
    return resolve(dirname(file), specifier).replaceAll('\\', '/')
}
