<script setup lang="ts">
const insight = useInsightBrowser()

onMounted(() => insight.track('ping'))
</script>

<template><main>Minimal Insight Nuxt consumer</main></template>
