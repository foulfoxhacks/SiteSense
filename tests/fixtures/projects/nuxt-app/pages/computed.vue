<script setup lang="ts">
const route = useRoute();
useSeoMeta({ title: () => `Page ${route.path}` });
</script>

<template><main>Computed</main></template>
