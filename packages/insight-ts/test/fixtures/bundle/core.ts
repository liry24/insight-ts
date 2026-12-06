import {
    createInsight,
    defineProvider,
    type CapabilityAdapterDefinition,
    type CapabilityContract,
    type CapabilitySchema,
} from 'insight-ts'

const contract: CapabilityContract<'usage', { account: string }> = {
    key: ({ account }) => account,
    merge: (_query, [contribution]) => ({ data: contribution?.result.data ?? { spent: 0 } }),
    name: 'usage',
    normalize: (input) => ({ account: String(input) }),
    plan: (query) => query,
}

const usage: CapabilityAdapterDefinition<
    'usage',
    CapabilitySchema<{ account: string }, { spent: number }>,
    { account: string },
    { spent: number }
> = {
    contract,
    execute: ({ account }) => ({ data: { spent: account.length } }),
}

Object.assign(globalThis, {
    __insightBundleFixture: createInsight({
        providers: [
            defineProvider({
                adapters: { usage },
                id: 'fixture',
            }),
        ],
    }),
})
