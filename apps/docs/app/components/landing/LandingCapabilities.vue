<script setup lang="ts">
const inferredTypes = [
    { label: 'aggregate', value: '{ pageViews: number | null; visits: number | null }' },
    { label: 'rows', value: '{ time: string; metrics: { pageViews; visits } }[]' },
    {
        label: 'meta',
        value: '{ queriedAt: string; quality?: QueryQuality; temporal?; freshness? }',
    },
]

const principles = [
    {
        title: 'Provider-aware',
        description: 'Sampling, freshness, and quality metadata stay visible on every result.',
        icon: 'mingcute:layers-line',
    },
    {
        title: 'Typed end to end',
        description:
            'Configured metrics and dimensions are inferred from your providers without extra generics.',
        icon: 'mingcute:code-line',
    },
    {
        title: 'Optional by design',
        description:
            'Providers, events, History, Nuxt, and OpenTelemetry stay out of the bundle until imported. Every error has a code, a fix, and a docs page.',
        icon: 'mingcute:checkbox-line',
    },
]
</script>

<template>
    <section class="border-default border-b py-20 sm:py-28">
        <UContainer>
            <div class="grid items-start gap-12 lg:grid-cols-[0.85fr_1.15fr] lg:gap-20">
                <div class="lg:sticky lg:top-28">
                    <p class="text-dimmed text-sm font-medium tracking-wide uppercase">
                        Typed queries
                    </p>
                    <h2
                        class="text-highlighted mt-4 text-4xl leading-tight font-semibold tracking-tight text-balance sm:text-5xl"
                    >
                        Queries that keep provider details visible.
                    </h2>
                    <p class="text-muted mt-6 text-lg leading-8">
                        Providers expose different capabilities. Insight.ts keeps those differences
                        in the typed query instead of hiding them behind a generic dashboard API.
                    </p>
                    <p class="text-muted mt-4 leading-7">
                        Metrics, dimensions, and filter operators are inferred from the configured
                        adapters, and each query is routed to the adapter that serves it.
                    </p>
                </div>

                <div class="border-default bg-muted/30 overflow-hidden rounded-2xl border">
                    <div class="border-default flex items-center gap-2 border-b px-5 py-3">
                        <span class="bg-muted size-2 rounded-full" />
                        <span class="bg-muted size-2 rounded-full" />
                        <span class="bg-muted size-2 rounded-full" />
                        <span class="text-dimmed ml-2 font-mono text-xs">traffic.ts</span>
                    </div>
                    <pre
                        class="bg-default/70 m-0 overflow-x-auto p-5 font-mono text-sm leading-7 sm:p-7"
                    ><code><span class="text-dimmed">const</span> traffic = <span class="text-dimmed">await</span> insight.query({
    select: { pageViews: <span class="text-highlighted">true</span>, visits: <span class="text-highlighted">true</span> },
    time: { last: <span class="text-highlighted">'7d'</span>, grain: <span class="text-highlighted">'day'</span> },
})</code></pre>

                    <dl class="divide-default border-default divide-y border-t">
                        <div
                            v-for="item in inferredTypes"
                            :key="item.label"
                            class="grid gap-1 px-5 py-3 sm:grid-cols-[7rem_1fr] sm:items-center sm:px-7"
                        >
                            <dt class="text-dimmed text-xs font-medium tracking-wide uppercase">
                                {{ item.label }}
                            </dt>
                            <dd
                                class="text-highlighted overflow-x-auto font-mono text-xs sm:text-sm"
                            >
                                {{ item.value }}
                            </dd>
                        </div>
                    </dl>
                </div>
            </div>

            <div class="mt-20 grid gap-4 sm:mt-28 md:grid-cols-3">
                <article
                    v-for="principle in principles"
                    :key="principle.title"
                    class="border-default rounded-2xl border p-6 sm:p-7"
                >
                    <UIcon :name="principle.icon" class="text-highlighted size-6" />
                    <h3 class="text-highlighted mt-8 text-xl font-semibold">
                        {{ principle.title }}
                    </h3>
                    <p class="text-muted mt-3 leading-7">
                        {{ principle.description }}
                    </p>
                </article>
            </div>
        </UContainer>
    </section>
</template>
