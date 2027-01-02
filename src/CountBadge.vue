<script setup>
// How many of a thing there are, as the compact `xN` chip in a box's header
// rather than a metric row of its own — a count is an attribute of the box,
// not a reading about it, and there it reads as part of the name.
//
// The static `replicas:` chip its callers fall back to looks the same on
// purpose: whether a scale is fixed in a compose file or moved by an
// autoscaler is about where the figure comes from, not what it means.

import { computed } from 'vue'
import { fetchLatestMetric } from './metrics.js'
import { useMetric } from './useMetric.js'

const props = defineProps({
  metric: { type: Object, required: true },
  resourceId: { type: String, required: true },
  // What one of them is called, for the tooltip — "3 pods", "2 replicas".
  noun: { type: String, default: 'replicas' },
})

const emit = defineEmits(['settled'])

const { status, data, errorMessage, isStale } = useMetric(
  () => fetchLatestMetric(props.metric, props.resourceId),
  () => emit('settled')
)

const count = computed(() => data.value?.value ?? null)

// A count that should be there and isn't shows as `x?` rather than
// vanishing: a box silently losing its chip looks the same as one that
// never had a scale to report.
const display = computed(() => {
  if (status.value === 'loading') return 'x…'
  return count.value === null ? 'x?' : `x${Math.round(count.value)}`
})

const title = computed(() => {
  if (status.value === 'error') return `fetch failed: ${errorMessage.value}`
  if (count.value === null) return `no ${props.noun} reported`
  return `${Math.round(count.value)} ${props.noun}`
})
</script>

<template>
  <span :class="{ 'metric-stale': isStale }" :title="title">{{ display }}</span>
</template>
