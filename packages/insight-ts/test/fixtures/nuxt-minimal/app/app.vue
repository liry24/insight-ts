<script setup lang="ts">
const insight = useInsightBrowser()

onMounted(() => insight.track('signup', { plan: 'free' }))
</script>

<template><main>Insight Nuxt fixture</main></template>
