<script setup lang="ts">
const features = [
    {
        title: 'History',
        description:
            'Keep additive metrics past provider retention in any unstorage-style KV store.',
    },
    {
        title: 'Events',
        description:
            'Validate events with any Standard Schema library and deliver them to every destination.',
    },
    {
        title: 'Nuxt',
        description:
            'One server config file provides a typed useInsight(), a browser relay, and a sync task.',
    },
    {
        title: 'OpenTelemetry',
        description:
            'Trace queries and Provider executions as insight.* spans, and link server events to the active trace.',
    },
]
</script>

<template>
    <section class="py-20 sm:py-28">
        <UContainer>
            <div class="grid gap-12 lg:grid-cols-2 lg:items-start lg:gap-20">
                <div>
                    <p class="text-dimmed text-sm font-medium tracking-wide uppercase">
                        Optional features
                    </p>
                    <h2
                        class="text-highlighted mt-4 text-4xl leading-tight font-semibold tracking-tight text-balance sm:text-5xl"
                    >
                        Add History, events, Nuxt, or OpenTelemetry when needed.
                    </h2>
                    <p class="text-muted mt-6 text-lg leading-8">
                        History answers matching Metric queries from storage and fetches only the
                        unsynced end of the range live. Events, History, and OpenTelemetry are
                        plugins, so core queries stay lean.
                    </p>

                    <pre
                        class="border-default bg-muted/30 mt-8 overflow-x-auto rounded-2xl border p-5 font-mono text-sm leading-7 sm:p-7"
                    ><code><span class="text-dimmed">await</span> insight.history.sync({ range })</code></pre>

                    <p class="text-dimmed mt-4 text-sm">
                        History needs only <code>getItem</code>, <code>setItem</code>, and
                        <code>removeItem</code>.
                    </p>
                </div>

                <div class="grid gap-3 sm:grid-cols-2">
                    <article
                        v-for="(feature, index) in features"
                        :key="feature.title"
                        class="border-default rounded-2xl border p-6"
                    >
                        <span class="text-dimmed font-mono text-xs">0{{ index + 1 }}</span>
                        <h3 class="text-highlighted mt-8 text-lg font-semibold">
                            {{ feature.title }}
                        </h3>
                        <p class="text-muted mt-3 text-sm leading-6">
                            {{ feature.description }}
                        </p>
                    </article>
                </div>
            </div>

            <div
                class="border-default bg-muted/30 mt-20 flex flex-col gap-6 rounded-3xl border p-7 sm:mt-28 sm:flex-row sm:items-center sm:justify-between sm:p-10"
            >
                <div>
                    <p class="text-highlighted text-2xl font-semibold tracking-tight sm:text-3xl">
                        Start with one typed provider.
                    </p>
                    <p class="text-muted mt-2">
                        Add History, events, Nuxt, or OpenTelemetry only where the application needs
                        them.
                    </p>
                </div>
                <div class="flex shrink-0 flex-wrap gap-3">
                    <UButton
                        to="/getting-started/first-query"
                        label="Build your first query"
                        trailing-icon="mingcute:arrow-right-line"
                        color="neutral"
                        size="lg"
                        class="rounded-full"
                    />
                    <UButton
                        to="/query/introduction"
                        label="Explore Query"
                        variant="outline"
                        color="neutral"
                        size="lg"
                        class="rounded-full"
                    />
                </div>
            </div>
        </UContainer>
    </section>
</template>
