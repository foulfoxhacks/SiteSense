<script setup lang="ts">
const visits = ref(0);

useSeoMeta({
  title: 'Nuxt fixture',
  description: 'The home page',
});
</script>

<template>
  <main>
    <h1>Home {{ visits }}</h1>
    <img src="/img/team.jpg" />
    <img :src="dynamicSrc" alt="bound" />
    <a href="/old-pricing">Pricing</a>
  </main>
</template>
