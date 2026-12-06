import { dirname, join, relative } from 'node:path'

import {
    addImports,
    addServerHandler,
    addServerImports,
    addServerTemplate,
    addTemplate,
    addTypeTemplate,
    defineNuxtModule,
    findPath,
    getNitroVersion,
} from 'nuxt/kit'
import type { Nuxt, NuxtModule } from 'nuxt/schema'

import { InsightError } from '../../core/errors.ts'
import type { NuxtInsightHistoryOptions, NuxtInsightModuleOptions } from './types.ts'

const relayRoute = '/api/_insight/events'
const syncTask = 'insight:history:sync'

interface History {
    capabilities?: readonly string[]
    days: number
    scopes?: readonly string[]
    sync: false | { cron?: string }
}

const module: NuxtModule<NuxtInsightModuleOptions> = defineNuxtModule<NuxtInsightModuleOptions>({
    defaults: { browser: {}, history: false },
    meta: {
        compatibility: { nuxt: '>=4.7.0' },
        configKey: 'insight',
        name: 'insight-ts',
    },
    async setup(options, nuxt) {
        const configPath = await findPath(join(nuxt.options.serverDir, 'insight.config'))
        if (!configPath) {
            throw new InsightError(
                'CONFIGURATION_MISSING',
                'insight-ts/nuxt requires server/insight.config.ts',
            )
        }
        const history = options.history ? historyOptions(options.history) : undefined
        const nitro3 = () => getNitroVersion(nuxt) === 3

        addServerTemplate({
            filename: '#insight/server',
            getContents: () => serverTemplate(configPath, history, nitro3()),
        })
        addServerImports([{ from: '#insight/server', name: 'useInsight' }])
        addTypeTemplate(
            {
                filename: 'types/insight-server.d.ts',
                getContents: () =>
                    serverTypes(typePath(nuxt, 'types/insight-server.d.ts', configPath), history),
            },
            { nitro: true, nuxt: true },
        )

        if (options.browser !== false) {
            const scope = options.browser?.scope
            const relay = addTemplate({
                filename: 'insight/relay.mjs',
                getContents: () => relayTemplate(scope),
                write: true,
            })
            addServerHandler({ handler: relay.dst, route: relayRoute })
            const browser = addTemplate({
                filename: 'insight/browser.mjs',
                getContents: () => browserTemplate,
                write: true,
            })
            addTemplate({
                filename: 'insight/browser.d.mts',
                getContents: () =>
                    browserTypes(typePath(nuxt, 'insight/browser.d.mts', configPath)),
                write: true,
            })
            addImports({ from: browser.dst, name: 'useInsightBrowser' })
        }

        if (!history) return
        const task = history.sync
            ? addTemplate({
                  filename: 'insight/history-sync.mjs',
                  getContents: () => syncTemplate(history, nitro3()),
                  write: true,
              }).dst
            : undefined
        nuxt.hook('nitro:config', (config) => {
            // The hook receives the Nitro 2 or Nitro 3 config; only shared fields are used.
            configureNitro(config, nuxt.options.dev, history, task)
        })
    },
})

export default module

interface NitroConfig {
    devStorage?: Record<string, unknown>
    experimental?: Record<string, unknown>
    kv?: Record<string, unknown>
    scheduledTasks?: Record<string, string | string[]>
    storage?: Record<string, unknown>
    tasks?: Record<string, { description?: string; handler: string }>
}

const historyOptions = (options: NuxtInsightHistoryOptions): History => {
    const days = (options.sync === false ? undefined : options.sync?.days) ?? 7
    if (!Number.isSafeInteger(days) || days <= 0) {
        throw new InsightError(
            'CONFIGURATION_INVALID',
            'insight.history.sync.days must be a positive integer',
        )
    }
    return {
        ...(options.capabilities ? { capabilities: options.capabilities } : {}),
        days,
        ...(options.scopes ? { scopes: options.scopes } : {}),
        sync:
            options.sync === false ? false : options.sync?.cron ? { cron: options.sync.cron } : {},
    }
}

const configureNitro = (
    config: NitroConfig,
    dev: boolean,
    history: History,
    task: string | undefined,
): void => {
    const mounts = dev
        ? [config.kv, config.storage, config.devStorage]
        : [config.kv, config.storage]
    if (!mounts.some((mount) => mount?.insight !== undefined)) {
        throw new InsightError(
            'CONFIGURATION_MISSING',
            'Insight History requires an "insight" storage mount: nitro.storage.insight, or nitro.kv.insight with Nitro 3',
        )
    }
    if (!task || !history.sync) return
    config.experimental = { ...config.experimental, tasks: true }
    config.tasks = {
        ...config.tasks,
        [syncTask]: { description: 'Capture missing Insight History', handler: task },
    }
    const cron = history.sync.cron
    if (cron) {
        const scheduled = config.scheduledTasks?.[cron] ?? []
        config.scheduledTasks = {
            ...config.scheduledTasks,
            [cron]: [...(Array.isArray(scheduled) ? scheduled : [scheduled]), syncTask],
        }
    }
}

/** A module path from a generated file to the config, without its extension. */
const typePath = (nuxt: Nuxt, filename: string, configPath: string): string => {
    const path = relative(dirname(join(nuxt.options.buildDir, filename)), configPath)
        .replaceAll('\\', '/')
        .replace(/\.[cm]?[jt]s$/, '')
    return path.startsWith('.') ? path : `./${path}`
}

const selection = (history: History): string =>
    [
        history.scopes ? `scopes: ${JSON.stringify(history.scopes)}` : '',
        history.capabilities ? `capabilities: ${JSON.stringify(history.capabilities)}` : '',
    ]
        .filter(Boolean)
        .map((entry) => `, ${entry}`)
        .join('')

const serverTemplate = (configPath: string, history: History | undefined, nitro3: boolean) => {
    const storage = nitro3
        ? "import { useKV } from 'nitro/kv'"
        : "import { useStorage as useKV } from 'nitropack/runtime'"
    return `import { createInsight } from 'insight-ts'
${history ? `import { createHistory } from 'insight-ts/history'\n${storage}\n` : ''}import config from ${JSON.stringify(configPath)}

let client
export function useInsight() {
  if (client) return client
  const options = typeof config === 'function' ? config() : config
  client = createInsight(${history ? `{ ...options, history: createHistory({ storage: useKV('insight')${selection(history)} }) }` : 'options'})
  return client
}
`
}

const serverTypes = (
    configModule: string,
    history: History | undefined,
): string => `declare module '#insight/server' {
  type InsightOptions = import('insight-ts').InsightConfigOptions<typeof import(${JSON.stringify(configModule)}).default>${history ? `\n    & { history: import('insight-ts').HistoryExtension<import('insight-ts/history').HistoryController> }` : ''}
  export function useInsight(): import('insight-ts').InsightClient<InsightOptions>
}
`

const relayTemplate = (
    scope: string | undefined,
): string => `import { defineHandler } from 'nuxt/server'
import { relayEvents } from 'insight-ts'
import { useInsight } from '#insight/server'

export default defineHandler((event) => relayEvents(event.req, useInsight()${scope ? `.scope(${JSON.stringify(scope)})` : ''}))
`

const browserTemplate = `import { createBrowserInsight } from 'insight-ts/browser'
import { useRuntimeConfig } from '#imports'

const server = { flush: () => Promise.resolve(), track() {} }
let client

export function useInsightBrowser() {
  if (import.meta.server) return server
  client ??= createBrowserInsight({
    endpoint: useRuntimeConfig().app.baseURL.replace(/\\/$/, '') + ${JSON.stringify(relayRoute)},
  })
  return client
}
`

const browserTypes = (
    configModule: string,
): string => `import type { EventDefinitions, EventInputs, InsightConfigOptions } from 'insight-ts'
import type { BrowserInsight } from 'insight-ts/browser'
import type config from ${JSON.stringify(configModule)}

type Events = InsightConfigOptions<typeof config> extends { events: infer TEvents extends EventDefinitions }
  ? TEvents
  : Record<never, never>

/** Track browser events through the relay. Calls on the server do nothing. */
export declare function useInsightBrowser(): BrowserInsight<EventInputs<Events>>
`

const syncTemplate = (
    history: History,
    nitro3: boolean,
): string => `import { defineTask } from ${JSON.stringify(nitro3 ? 'nitro/task' : 'nitropack/runtime')}
import { useInsight } from '#insight/server'

export default defineTask({
  meta: { description: 'Capture missing Insight History', name: ${JSON.stringify(syncTask)} },
  async run({ payload }) {
    const to = Date.now()
    const range = payload?.range ?? { from: new Date(to - ${history.days} * 86400000).toISOString(), to: new Date(to).toISOString() }
    const result = await useInsight().history.sync({
      range,
      ...(payload?.scopes ? { scopes: payload.scopes } : {}),
      ...(payload?.capabilities ? { capabilities: payload.capabilities } : {}),
    })
    return { result }
  },
})
`
