/* oxlint-disable no-await-in-loop -- a small worker pool bounds how many fixtures build at once */

import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gzipSync } from 'node:zlib'

import { build } from 'vite'

import { bunCache, installConsumer, packTarball, run, tempEnv } from './shared/pack.ts'

interface BundleMeasurement {
    gzip: number
    name: string
    raw: number
}

interface BundleReport {
    invariants: readonly string[]
    results: readonly BundleMeasurement[]
    version: 1
}

/** How many Vite builds run at once; each holds its module graph in memory. */
const bundleConcurrency = 4
const cliArguments = process.argv.slice(2)
const output = option('--output')

if (cliArguments[0] === '--compare') {
    const base = await readReport(required(cliArguments[1], 'base report'))
    const head = await readReport(required(cliArguments[2], 'head report'))
    await emit(compare(base, head), output)
} else {
    const packageRoot = resolve(option('--package-root') ?? join(import.meta.dir, '..'))
    await emit(JSON.stringify(await measure(packageRoot), null, 2) + '\n', output)
}

async function measure(packageRoot: string): Promise<BundleReport> {
    const root = await mkdtemp(join(tmpdir(), 'insight-ts-bundles-'))
    try {
        const tarball = await packTarball(packageRoot, root)
        const consumer = join(root, 'consumer')
        const temporary = join(root, 'tmp')
        await mkdir(temporary, { recursive: true })
        const env = tempEnv(temporary)
        await installConsumer({
            cache: bunCache(),
            dependencies: ['nuxt@4.7.1', '@opentelemetry/api@1.9.1'],
            directory: consumer,
            env,
            name: 'insight-ts-bundle-consumer',
            tarball,
        })
        await cp(join(packageRoot, 'test', 'fixtures', 'bundle'), join(consumer, 'fixtures'), {
            recursive: true,
        })

        // Measuring an older base skips fixtures it does not have.
        const entries = [
            'core',
            'browser',
            'diagnostics',
            'diagnostics-warning',
            'events',
            'metrics',
            'history',
            'cloudflare',
            'cloudflare-events',
            'google-search-console',
            'opentelemetry',
        ].filter((name) => existsSync(join(consumer, 'fixtures', `${name}.ts`)))
        const checkInvariants = !cliArguments.includes('--no-invariants')
        const nuxt = join(consumer, 'fixtures', 'nuxt')
        // The Nuxt build runs in its own process beside the Vite builds; both settle before the
        // temporary directory is removed.
        const [bundles, nuxtBuild] = await Promise.allSettled([
            mapLimit(entries, bundleConcurrency, (name) => bundle(consumer, name)),
            run([process.execPath, 'x', 'nuxt', 'build'], nuxt, {
                ...env,
                NITRO_PRESET: 'node_server',
            }),
        ])
        if (bundles.status === 'rejected') throw bundles.reason
        if (nuxtBuild.status === 'rejected') throw nuxtBuild.reason
        const built = bundles.value
        const results: BundleMeasurement[] = built.map(({ measurement }) => measurement)
        const modules = new Map(built.map(({ graph }, index) => [entries[index]!, graph]))
        const codes = new Map(built.map(({ code }, index) => [entries[index]!, code]))

        if (checkInvariants) {
            assertExcludes(
                modules,
                ['diagnostics-warning'],
                ['/dist/index.js', '/dist/adapter-', '/dist/events.js', '/dist/history.js'],
            )
            // One file holds every Cloudflare Provider, so its readers are found by their requests.
            assertCodeExcludes(
                codes,
                ['cloudflare-events'],
                ['rumPageloadEventsAdaptiveGroups', 'analytics_engine/sql', 'telemetry/query'],
            )
            const frameworks = ['/node_modules/nuxt/', '/node_modules/@opentelemetry/']
            assertExcludes(
                modules,
                entries.filter((name) => name !== 'opentelemetry'),
                frameworks,
            )
            assertExcludes(
                modules,
                ['core'],
                [
                    '/dist/events.js',
                    '/dist/metrics.js',
                    '/dist/history.js',
                    '/dist/cloudflare.js',
                    '/dist/google-search-console.js',
                ],
            )
            assertExcludes(
                modules,
                ['browser'],
                [
                    '/dist/index.js',
                    '/dist/events.js',
                    '/dist/history.js',
                    '/dist/metrics.js',
                    '/node_modules/nostics/',
                ],
            )
            assertExcludes(
                modules,
                ['core', 'events', 'metrics', 'history'],
                ['/dist/cloudflare.js', '/dist/google-search-console.js'],
            )
            assertExcludes(modules, ['events'], ['/dist/history.js', '/dist/metrics.js'])
        }

        const client = await readText([join(nuxt, '.output', 'public')])
        const server = await readText([join(nuxt, '.output', 'server')])
        if (checkInvariants) {
            for (const marker of [
                'relayEvents requires insight.events',
                'history:v5',
                'server-only-bundle-fixture',
            ]) {
                if (client.includes(marker)) {
                    throw new Error(`Nuxt client bundle contains server marker ${marker}`)
                }
            }
            if (server.includes('history:v5')) {
                throw new Error('Nuxt server bundle contains History without History configured')
            }
        }
        const strip = [...allForms(consumer), ...allForms('node_modules/.cache/nuxt/')]
        results.push(
            await measureDirectory('nuxt-client', join(nuxt, '.output', 'public'), strip),
            await measureDirectory('nuxt-server', join(nuxt, '.output', 'server'), strip),
        )

        return {
            invariants: [
                'Non-integration entries exclude Nuxt and OpenTelemetry',
                'Core excludes the Metrics entry, events, History, and Providers',
                'warningDiagnostic alone excludes Core, Metric adapters, events, and History',
                'cloudflareAnalyticsEngineEvents alone excludes every Cloudflare reader',
                'Browser excludes server Core, events, History, Metric contracts, and every dependency',
                'Events excludes History, Metric contracts, and Providers',
                'Nuxt client bundle excludes server Core, History, and server config',
                'Nuxt server bundle excludes History unless History is configured',
            ],
            results,
            version: 1,
        }
    } finally {
        await rm(root, { force: true, recursive: true })
    }
}

async function bundle(
    consumer: string,
    name: string,
): Promise<{ code: string; graph: readonly string[]; measurement: BundleMeasurement }> {
    const built = await build({
        build: {
            rollupOptions: { input: join(consumer, 'fixtures', `${name}.ts`) },
            target: 'es2022',
            write: false,
        },
        configFile: false,
        logLevel: 'error',
        root: consumer,
    })
    if (!Array.isArray(built) && 'close' in built) {
        throw new Error('Vite unexpectedly started in watch mode')
    }
    const outputs = (Array.isArray(built) ? built : [built]).flatMap((result) => result.output)
    const code = outputs.flatMap((file) => ('code' in file ? [file.code] : []))
    return {
        code: code.join('\n'),
        graph: outputs.flatMap((file) => ('modules' in file ? Object.keys(file.modules) : [])),
        measurement: size(
            name,
            code.map((text) => Buffer.from(text)),
        ),
    }
}

/** Map with at most `limit` calls in flight, keeping the input order. */
async function mapLimit<T, R>(
    items: readonly T[],
    limit: number,
    map: (item: T) => Promise<R>,
): Promise<R[]> {
    const results: R[] = []
    let next = 0
    const worker = async () => {
        while (next < items.length) {
            const index = next
            next += 1
            results[index] = await map(items[index]!)
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
    return results
}

function assertCodeExcludes(
    codes: ReadonlyMap<string, string>,
    entries: readonly string[],
    forbidden: readonly string[],
): void {
    for (const entry of entries) {
        const code = codes.get(entry) ?? ''
        for (const marker of forbidden) {
            if (code.includes(marker)) {
                throw new Error(`${entry} consumer includes ${marker}; it did not tree-shake`)
            }
        }
    }
}

async function measureDirectory(
    name: string,
    directory: string,
    strip: readonly string[],
): Promise<BundleMeasurement> {
    const files: Buffer[] = []
    for (const file of new Bun.Glob('**/*.{css,js,mjs}').scanSync({ cwd: directory })) {
        let text = await Bun.file(join(directory, file)).text()
        for (const pattern of strip) text = text.replaceAll(pattern, '')
        files.push(Buffer.from(text))
    }
    return size(name, files)
}

function size(name: string, files: readonly Buffer[]): BundleMeasurement {
    return {
        gzip: files.reduce((total, file) => total + gzipSync(file).byteLength, 0),
        name,
        raw: files.reduce((total, file) => total + file.byteLength, 0),
    }
}

function assertExcludes(
    modules: ReadonlyMap<string, readonly string[]>,
    entries: readonly string[],
    forbidden: readonly string[],
): void {
    for (const entry of entries) {
        const entryModules = modules.get(entry)
        if (!entryModules) throw new Error(`Missing bundle measurement for entry "${entry}"`)
        const graph = normalize(entryModules)
        for (const dependency of forbidden) {
            if (graph.includes(dependency)) {
                throw new Error(`${entry} consumer includes forbidden dependency ${dependency}`)
            }
        }
    }
}

function normalize(modules: readonly string[]): string {
    return modules.join('\n').replaceAll('\\', '/')
}

async function readText(directories: readonly string[]): Promise<string> {
    const files = directories.flatMap((directory) =>
        [...new Bun.Glob('**/*.{css,js,json,mjs,ts}').scanSync({ cwd: directory })].map((file) =>
            join(directory, file),
        ),
    )
    return (await Promise.all(files.map((file) => Bun.file(file).text()))).join('\n')
}

function allForms(value: string): string[] {
    const normalized = value.replaceAll('\\', '/')
    const encoded = encodeURIComponent(normalized)
    return [value, normalized, encoded, encoded.replace(/\W/g, '_')]
}

function compare(base: BundleReport, head: BundleReport): string {
    const baseByName = new Map(base.results.map((result) => [result.name, result]))
    const rows = head.results.map((current) => {
        const previous = baseByName.get(current.name)
        if (!previous) {
            return `| ${current.name} | — | ${bytes(current.raw)} | — | — | ${bytes(current.gzip)} | — |`
        }
        return `| ${current.name} | ${bytes(previous.raw)} | ${bytes(current.raw)} | ${delta(previous.raw, current.raw)} | ${bytes(previous.gzip)} | ${bytes(current.gzip)} | ${delta(previous.gzip, current.gzip)} |`
    })
    return `## Consumer bundle sizes

| fixture | main raw | PR raw | Δ raw | main gzip | PR gzip | Δ gzip |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
${rows.join('\n')}

Size changes are informational. Dependency-boundary invariants still fail the bundle job.
`
}

function bytes(value: number): string {
    return `${(value / 1024).toFixed(1)} KiB`
}

function delta(base: number, head: number): string {
    const change = head - base
    if (change === 0) return '—'
    const formatted = Math.abs(change) < 1024 ? `${Math.abs(change)} B` : bytes(Math.abs(change))
    const percent =
        base === 0 ? '' : ` (${change > 0 ? '+' : ''}${((change / base) * 100).toFixed(1)}%)`
    return `${change > 0 ? '+' : '-'}${formatted}${percent}`
}

function option(name: string): string | undefined {
    const index = cliArguments.indexOf(name)
    return index === -1 ? undefined : cliArguments[index + 1]
}

function required(value: string | undefined, name: string): string {
    if (!value) throw new Error(`Missing ${name}`)
    return value
}

async function emit(value: string, path: string | undefined): Promise<void> {
    if (path) await Bun.write(path, value)
    else process.stdout.write(value)
}

async function readReport(path: string): Promise<BundleReport> {
    const value: unknown = JSON.parse(await Bun.file(path).text())
    if (!isBundleReport(value)) throw new Error(`Invalid bundle report: ${path}`)
    return value
}

function isBundleReport(value: unknown): value is BundleReport {
    return (
        isRecord(value) &&
        value.version === 1 &&
        Array.isArray(value.invariants) &&
        value.invariants.every((item) => typeof item === 'string') &&
        Array.isArray(value.results) &&
        value.results.every(isBundleMeasurement)
    )
}

function isBundleMeasurement(value: unknown): value is BundleMeasurement {
    return (
        isRecord(value) &&
        typeof value.name === 'string' &&
        typeof value.raw === 'number' &&
        typeof value.gzip === 'number'
    )
}

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
    return typeof value === 'object' && value !== null
}
