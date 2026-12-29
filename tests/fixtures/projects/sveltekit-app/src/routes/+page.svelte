<script lang="ts">
  let count = $state(0);
  const style = { color: "red" };
</script>

<svelte:head>
	<title>SvelteKit fixture</title>
	<meta name="description" content="The home page" />
</svelte:head>

<h1>Home {count}</h1>
{#if count > 1}
  <p>More than one</p>
{/if}
<img src="/hero.png" />
<a href="/old">Old link</a>
