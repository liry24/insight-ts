/* eslint-disable no-await-in-loop -- Nuxt fixtures share compiler caches and build sequentially */

import { spawn } from 'node:child_process'
import { access, readFile, readdir, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildNuxt, loadNuxt } from 'nuxt/kit'
import { describe, expect, it } from 'vitest'

const fixtures = fileURLToPath(new URL('./fixtures/', import.meta.url))
const relay = '/api/_insight/events'

describe('Nuxt module production builds', () => {
    it('relays browser events and resolves the config factory at runtime', async () => {
        await serve('nuxt-minimal', { NUXT_FIXTURE_REQUESTS: '42' }, async (request, output) => {
            const accepted = await request(
                relay,
                events({ name: 'signup', properties: { plan: 'pro' } }),
            )
            const rejected = await request(
                relay,
                events({ name: 'signup', properties: { plan: 'team' } }),
            )

            expect(accepted.status).toBe(204)
            expect(rejected.status).toBe(400)
            // The page calls useInsightBrowser() during SSR, where it returns a no-op client.
            expect((await request('/')).status).toBe(200)
            await expect((await request('/api/state')).json()).resolves.toMatchObject({
                delivered: [{ name: 'signup', origin: 'client', properties: { plan: 'pro' } }],
                requests: 42,
            })
            const client = await readText(join(output, 'public'))
            expect(client).toContain(relay)
            expect(client).not.toContain('server-only-fixture')
            const server = await readText(join(output, 'server'))
            expect(server).not.toContain('history:v5')
            // The describe endpoint and the warning reporter exist only in development.
            expect(server).not.toContain('/api/_insight/describe')
            expect(server).not.toContain('nuxtDevWarnings')
        })
    }, 300_000)

    it('captures History with the sync Task and answers from Nitro storage', async () => {
        await serve('nuxt-history', {}, async (request, output) => {
            const range = { from: '2026-08-01T00:00:00Z', to: '2026-08-04T00:00:00Z' }

            await expect((await request('/api/sync', { range })).json()).resolves.toEqual({
                fetched: 1,
                skipped: 0,
            })
            await expect((await request('/api/sync', { range })).json()).resolves.toEqual({
                fetched: 0,
                skipped: 1,
            })
            await expect((await request('/api/traffic')).json()).resolves.toEqual({
                quality: { source: 'history' },
                requests: 6,
            })
            expect((await request(relay, events({ name: 'deploy' }))).status).toBe(204)
            await expect((await request('/api/state')).json()).resolves.toMatchObject({
                delivered: [{ name: 'deploy', origin: 'client', properties: {} }],
                // One whole-month capture; the query is answered without Provider I/O.
                executions: ['2026-08-01T00:00:00.000Z'],
            })
            const server = await readText(join(output, 'server'))
            expect(server).toContain('history:v5')
            expect(server).toContain('0 3 * * *')
        })
    }, 300_000)

    it('registers the describe endpoint only on the development server', async () => {
        const directory = join(fixtures, 'nuxt-minimal')
        try {
            const nuxt = await loadNuxt({ cwd: directory, dev: true, ready: true })
            try {
                expect(nuxt.options.serverHandlers).toContainEqual(
                    expect.objectContaining({ method: 'get', route: '/api/_insight/describe' }),
                )
            } finally {
                await nuxt.close()
            }
        } finally {
            await cleanup(directory)
        }
    }, 120_000)

    it.each([
        ['nuxt-config-missing', 'insight-ts/nuxt requires server/insight.config.ts'],
        ['nuxt-history-missing', 'Insight History requires an "insight" storage mount'],
    ])(
        'fails %s setup with INSIGHT_C1001',
        async (fixture, message) => {
            const directory = join(fixtures, fixture)
            try {
                await expect(build(directory)).rejects.toMatchObject({
                    code: 'INSIGHT_C1001',
                    message: expect.stringContaining(message),
                })
            } finally {
                await cleanup(directory)
            }
        },
        120_000,
    )
})

type Request = (path: string, body?: unknown) => Promise<Response>

const events = (...batch: unknown[]) => ({ events: batch })

async function serve(
    fixture: string,
    env: Record<string, string>,
    run: (request: Request, output: string) => Promise<void>,
): Promise<void> {
    const directory = join(fixtures, fixture)
    const output = join(directory, '.output')
    try {
        await build(directory)
        const port = await freePort()
        const server = spawn(process.execPath, [join(output, 'server', 'index.mjs')], {
            env: { ...process.env, ...env, NITRO_HOST: '127.0.0.1', NITRO_PORT: String(port) },
            stdio: 'ignore',
        })
        try {
            const request: Request = (path, body) =>
                fetch(
                    `http://127.0.0.1:${port}${path}`,
                    body === undefined
                        ? {}
                        : {
                              body: JSON.stringify(body),
                              headers: { 'content-type': 'application/json' },
                              method: 'POST',
                          },
                )
            await ready(request)
            await run(request, output)
        } finally {
            server.kill()
        }
    } finally {
        await cleanup(directory)
    }
}

async function build(directory: string): Promise<void> {
    await cleanup(directory)
    const nuxt = await loadNuxt({ cwd: directory, ready: true })
    try {
        await buildNuxt(nuxt)
    } finally {
        await nuxt.close()
    }
}

async function ready(request: Request): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        try {
            await request('/')
            return
        } catch {
            await new Promise((resolve) => setTimeout(resolve, 100))
        }
    }
    throw new Error('The fixture server did not start')
}

function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = createServer()
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
            const address = server.address()
            server.close(() =>
                typeof address === 'object' && address
                    ? resolve(address.port)
                    : reject(new Error('No port')),
            )
        })
    })
}

async function cleanup(directory: string): Promise<void> {
    await Promise.all(
        ['.nuxt', '.output', 'node_modules'].map((name) =>
            rm(join(directory, name), { force: true, recursive: true }),
        ),
    )
}

async function readText(directory: string): Promise<string> {
    try {
        await access(directory)
    } catch {
        return ''
    }
    const chunks: string[] = []
    for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
        if (entry.isFile() && /\.(?:js|mjs)$/.test(entry.name)) {
            chunks.push(await readFile(join(entry.parentPath, entry.name), 'utf8'))
        }
    }
    return chunks.join('\n')
}
