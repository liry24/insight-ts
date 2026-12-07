import { describe, expect, it } from 'vitest'

import { configureNitro, historyOptions, type NitroConfig } from '../src/integrations/nuxt/nitro.ts'

const task = '/build/insight/history-sync.mjs'
const mount = { driver: 'memory' }

describe('Nuxt History Nitro configuration', () => {
    it.each([
        ['Nitro 3', true, false, { kv: { insight: mount } }],
        ['Nitro 2', false, false, { storage: { insight: mount } }],
        ['the Nitro 2 dev server', false, true, { devStorage: { insight: mount } }],
    ] as const)('accepts the insight mount %s reads', (_name, nitro3, dev, mounts) => {
        const config: NitroConfig = { ...mounts }
        const history = historyOptions({ sync: { cron: '0 3 * * *' } })

        configureNitro(config, { dev, history, nitro3, task })
        configureNitro(config, { dev, history, nitro3, task })

        expect(config).toMatchObject({
            experimental: { tasks: true },
            // A second run of the hook schedules the Task once.
            scheduledTasks: { '0 3 * * *': ['insight:history:sync'] },
            tasks: { 'insight:history:sync': { handler: task } },
        })
    })

    it.each([
        ['Nitro 3 given only a Nitro 2 mount', true, false, { storage: { insight: mount } }],
        ['Nitro 2 given only a Nitro 3 mount', false, false, { kv: { insight: mount } }],
        [
            'a Nitro 2 build given only a dev mount',
            false,
            false,
            { devStorage: { insight: mount } },
        ],
        ['a mount that is not an object', false, false, { storage: { insight: 'memory' } }],
    ] as const)('rejects %s', (_name, nitro3, dev, mounts) => {
        expect(() =>
            configureNitro({ ...mounts }, { dev, history: historyOptions({}), nitro3, task }),
        ).toThrow(
            expect.objectContaining({
                code: 'INSIGHT_C1001',
                message: expect.stringContaining(
                    nitro3 ? 'nitro.kv.insight' : 'nitro.storage.insight',
                ),
            }),
        )
    })

    it('keeps tasks it does not own and registers none when sync is off', () => {
        const config: NitroConfig = {
            scheduledTasks: { '0 3 * * *': 'app:cleanup' },
            storage: { insight: mount },
        }

        configureNitro(config, {
            dev: false,
            history: historyOptions({ sync: { cron: '0 3 * * *' } }),
            nitro3: false,
            task,
        })
        expect(config.scheduledTasks).toEqual({
            '0 3 * * *': ['app:cleanup', 'insight:history:sync'],
        })

        const manual: NitroConfig = { storage: { insight: mount } }
        configureNitro(manual, {
            dev: false,
            history: historyOptions({ sync: false }),
            nitro3: false,
            task: undefined,
        })
        expect(manual).toEqual({ storage: { insight: mount } })
    })

    it.each([0, 36_501, 1.5, Number.NaN])('rejects %s sync days', (days) => {
        expect(() => historyOptions({ sync: { days } })).toThrow(
            expect.objectContaining({ code: 'INSIGHT_C1002' }),
        )
    })
})
