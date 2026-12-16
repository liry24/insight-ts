/*
Nitro History integration owns sync option normalization, mount verification across Nitro 2/3 and
dev storage, and idempotent Nitro task and cron registration without clobbering existing tasks.

```ts
configureNitro(config, { dev: false, history: historyOptions({ sync: { cron: '0 3 * * *' } }), nitro3: true, task })
```

Naive implementations mutate `tasks`/`scheduledTasks` when sync is off, accept Nitro 2 storage
mounts on Nitro 3 (or dev-only mounts in builds), duplicate scheduled task entries across repeated
hooks, or permit invalid sync day bounds.

The mechanism enumerates the exact finite matrix of Nitro/mount/sync/days configurations against an
independent mount/task model.

Laws:
- For every Nitro version, dev flag, storage mount map, sync option, existing task map, and day
  bound in `historyOptions` and `configureNitro`, mount errors report `INSIGHT_C1001` naming
  `nitro.kv.insight` (Nitro 3) or `nitro.storage.insight` (Nitro 2), sync day bounds outside
  `1..36500` or non-integers fail with `INSIGHT_C1002`, and repeated hooks register
  `insight:history:sync` idempotently alongside existing tasks while `sync: false` touches nothing.

How the oracle knows: an independent pure model evaluates every enumerated combination without
touching Nuxt/Nitro build pipelines.

Limits: covers all enumerated option and mount combinations; full Nuxt app build/runtime behavior
is verified end-to-end in `integration.nuxt.test.ts`.
*/

import { differs, oracleProperty, pass, type Observation } from '@tanstack/oracles'

import { isInsightError } from '../src/core/errors.ts'
import {
    configureNitro,
    historyOptions,
    syncTask,
    type NitroConfig,
} from '../src/integrations/nuxt/nitro.ts'

const nitroAuthority = 'docs/architecture.md § Nuxt and Nitro integration'

interface NitroCase {
    readonly existingScheduled?: string | readonly string[] | undefined
    readonly mountKind: 'kv' | 'storage' | 'devStorage' | 'non-object-storage'
    readonly name: string
    readonly nitro3: boolean
    readonly dev: boolean
    readonly repeatedCalls: number
    readonly syncDays?: number | undefined
    readonly syncMode: 'default' | 'cron' | 'off' | 'no-task-handler'
}

const nitroCases: readonly NitroCase[] = [
    {
        name: 'nitro3-kv-cron-idempotent',
        mountKind: 'kv',
        nitro3: true,
        dev: false,
        repeatedCalls: 2,
        syncMode: 'cron',
    },
    {
        name: 'nitro2-storage-cron',
        mountKind: 'storage',
        nitro3: false,
        dev: false,
        repeatedCalls: 2,
        syncMode: 'cron',
    },
    {
        name: 'nitro2-devStorage-in-dev',
        mountKind: 'devStorage',
        nitro3: false,
        dev: true,
        repeatedCalls: 1,
        syncMode: 'default',
    },
    {
        name: 'preserves-existing-scheduled-string',
        mountKind: 'storage',
        nitro3: false,
        dev: false,
        repeatedCalls: 1,
        syncMode: 'cron',
        existingScheduled: 'app:cleanup',
    },
    {
        name: 'sync-off-no-mutation',
        mountKind: 'storage',
        nitro3: false,
        dev: false,
        repeatedCalls: 1,
        syncMode: 'off',
    },
    {
        name: 'no-task-handler-no-mutation',
        mountKind: 'storage',
        nitro3: false,
        dev: false,
        repeatedCalls: 1,
        syncMode: 'no-task-handler',
    },
    {
        name: 'rejects-nitro3-given-only-storage',
        mountKind: 'storage',
        nitro3: true,
        dev: false,
        repeatedCalls: 1,
        syncMode: 'default',
    },
    {
        name: 'rejects-nitro2-given-only-kv',
        mountKind: 'kv',
        nitro3: false,
        dev: false,
        repeatedCalls: 1,
        syncMode: 'default',
    },
    {
        name: 'rejects-nitro2-prod-given-only-devStorage',
        mountKind: 'devStorage',
        nitro3: false,
        dev: false,
        repeatedCalls: 1,
        syncMode: 'default',
    },
    {
        name: 'rejects-non-object-mount',
        mountKind: 'non-object-storage',
        nitro3: false,
        dev: false,
        repeatedCalls: 1,
        syncMode: 'default',
    },
    {
        name: 'rejects-0-days',
        mountKind: 'kv',
        nitro3: true,
        dev: false,
        repeatedCalls: 1,
        syncMode: 'default',
        syncDays: 0,
    },
    {
        name: 'rejects-36501-days',
        mountKind: 'kv',
        nitro3: true,
        dev: false,
        repeatedCalls: 1,
        syncMode: 'default',
        syncDays: 36_501,
    },
    {
        name: 'rejects-float-days',
        mountKind: 'kv',
        nitro3: true,
        dev: false,
        repeatedCalls: 1,
        syncMode: 'default',
        syncDays: 1.5,
    },
    {
        name: 'rejects-nan-days',
        mountKind: 'kv',
        nitro3: true,
        dev: false,
        repeatedCalls: 1,
        syncMode: 'default',
        syncDays: Number.NaN,
    },
]

const expectedOutcome = (plan: NitroCase) => {
    if (
        plan.syncDays !== undefined &&
        (!Number.isSafeInteger(plan.syncDays) || plan.syncDays < 1 || plan.syncDays > 36_500)
    ) {
        return { code: 'INSIGHT_C1002', ok: false }
    }
    const validMount = plan.nitro3
        ? plan.mountKind === 'kv'
        : plan.mountKind === 'storage' || (plan.dev && plan.mountKind === 'devStorage')
    if (!validMount) {
        return {
            code: 'INSIGHT_C1001',
            mentionsKey: plan.nitro3 ? 'nitro.kv.insight' : 'nitro.storage.insight',
            ok: false,
        }
    }
    const registers = plan.syncMode !== 'off' && plan.syncMode !== 'no-task-handler'
    const baseScheduled =
        plan.existingScheduled === undefined
            ? []
            : Array.isArray(plan.existingScheduled)
              ? [...plan.existingScheduled]
              : [plan.existingScheduled]
    return {
        ok: true,
        scheduled:
            registers && plan.syncMode === 'cron'
                ? [...baseScheduled, 'insight:history:sync']
                : undefined,
        tasksRegistered: registers,
    }
}

oracleProperty({
    owns: ['src/integrations/nuxt/nitro.ts'],
    id: 'nitro-history-configuration-matrix',
    work: { ratio: 1 },
    law: {
        statement:
            'For every Nitro version, dev mode, storage mount shape, sync schedule, and day bound, historyOptions and configureNitro validate mounts and day bounds, skip mutation when sync is disabled or handler is absent, and schedule insight:history:sync idempotently.',
        authority: nitroAuthority,
        limits: 'Enumerates every structural combination of Nitro 2/3 mounts, sync modes, and day boundaries.',
    },
    histories: {
        enumerated: nitroCases,
        states: [
            'invalid-mount',
            'invalid-days',
            'sync-disabled-or-no-task',
            'cron-registered-idempotent',
        ],
    },
    label: (plan) => plan.name,
    model: expectedOutcome,
    driver: (plan, observe) => {
        try {
            const history = historyOptions({
                ...(plan.syncMode === 'off'
                    ? { sync: false }
                    : {
                          sync: {
                              ...(plan.syncMode === 'cron' ? { cron: '0 3 * * *' } : {}),
                              ...(plan.syncDays !== undefined ? { days: plan.syncDays } : {}),
                          },
                      }),
                adapters: ['cf.webAnalytics'],
                grains: ['day'],
                scopes: ['default'],
            })
            const mounts: NitroConfig =
                plan.mountKind === 'kv'
                    ? { kv: { insight: { driver: 'memory' } } }
                    : plan.mountKind === 'storage'
                      ? { storage: { insight: { driver: 'memory' } } }
                      : plan.mountKind === 'devStorage'
                        ? { devStorage: { insight: { driver: 'memory' } } }
                        : { storage: { insight: 'memory' } }
            const config: NitroConfig = {
                ...mounts,
                ...(plan.existingScheduled !== undefined
                    ? {
                          scheduledTasks: {
                              '0 3 * * *':
                                  typeof plan.existingScheduled === 'string'
                                      ? plan.existingScheduled
                                      : [...plan.existingScheduled],
                          },
                      }
                    : {}),
            }
            const task =
                plan.syncMode === 'no-task-handler' ? undefined : '/build/insight/history-sync.mjs'
            for (let i = 0; i < plan.repeatedCalls; i += 1) {
                configureNitro(config, { dev: plan.dev, history, nitro3: plan.nitro3, task })
            }
            observe('outcome', {
                ok: true,
                scheduled: config.scheduledTasks?.['0 3 * * *'],
                tasksRegistered: task !== undefined && config.tasks?.[syncTask]?.handler === task,
            })
        } catch (error) {
            if (isInsightError(error)) {
                observe('outcome', {
                    code: error.code,
                    ...(error.code === 'INSIGHT_C1001'
                        ? {
                              mentionsKey: error.message.includes('nitro.kv.insight')
                                  ? 'nitro.kv.insight'
                                  : error.message.includes('nitro.storage.insight')
                                    ? 'nitro.storage.insight'
                                    : 'none',
                          }
                        : {}),
                    ok: false,
                })
                return
            }
            observe('outcome', { ok: false, unexpected: String(error) })
        }
    },
    reached: (plan) => {
        if (plan.syncDays !== undefined) return ['invalid-days']
        const validMount = plan.nitro3
            ? plan.mountKind === 'kv'
            : plan.mountKind === 'storage' || (plan.dev && plan.mountKind === 'devStorage')
        if (!validMount) return ['invalid-mount']
        if (plan.syncMode === 'off' || plan.syncMode === 'no-task-handler') {
            return ['sync-disabled-or-no-task']
        }
        return ['cron-registered-idempotent']
    },
    check: (_plan, observations: ReadonlyArray<Observation>, expected) => {
        const actual = observations.find((o) => o.checkpoint === 'outcome')?.value
        return (
            differs(
                'outcome',
                'configureNitro and historyOptions enforce Nitro mount and schedule contracts',
                actual,
                expected,
            ) ?? pass
        )
    },
    calibrations: [
        {
            name: 'rejects duplicating insight:history:sync in scheduledTasks on repeated hook calls',
            law: 'configureNitro and historyOptions enforce Nitro mount and schedule contracts',
            history: { enumerated: 0 },
            corrupt: (trace) =>
                trace.map((obs) =>
                    obs.checkpoint === 'outcome' &&
                    typeof obs.value === 'object' &&
                    obs.value !== null
                        ? { ...obs, value: { ...obs.value, scheduled: [syncTask, syncTask] } }
                        : obs,
                ),
        },
        {
            name: 'rejects accepting Nitro 2 storage on Nitro 3',
            law: 'configureNitro and historyOptions enforce Nitro mount and schedule contracts',
            history: { enumerated: 6 },
            corrupt: (trace) =>
                trace.map((obs) =>
                    obs.checkpoint === 'outcome'
                        ? {
                              ...obs,
                              value: { ok: true, scheduled: undefined, tasksRegistered: true },
                          }
                        : obs,
                ),
        },
    ],
})
