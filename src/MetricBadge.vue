<script setup>
// Generic single-metric badge: "TYPE value", live-refreshed on the shared
// 30s timer. Used for anything that isn't part of the cpu-busy/cpu-wait/
// cpu-steal family — those get grouped into one CpuBadge by the caller
// (see metrics.js's partitionCpuMetrics) before this component ever sees
// them, so it doesn't need to know that family exists.

import { computed, watch } from 'vue'
import {
  fetchLatestMetric,
  resolveMetricQuery,
  customMetricColor,
  severityColor,
  formatDuration,
} from './metrics.js'
import { useMetric } from './useMetric.js'

const props = defineProps({
  metric: { type: Object, required: true },
  resourceId: { type: String, required: true },
})

const emit = defineEmits(['settled', 'empty-change'])

// See useMetric.js/CpuBadge.vue — handles the mount+refresh+status
// lifecycle; this badge just derives its own fields from whatever it last
// fetched. `data` here is the raw backend result itself ({value,
// timestamp, window}), not a composite object like the other badges'
// fetchXMetrics — there's nothing to derive beyond unwrapping `.value`.
const { status, data, errorMessage, isStale } = useMetric(
  () => fetchLatestMetric(props.metric, props.resourceId),
  () => emit('settled')
)
const value = computed(() => data.value?.value ?? null)

// `type: custom` carries its own display name/unit/thresholds in
// stack.yaml, rather than this component hardcoding a per-type table the
// way CpuBadge/MemBadge/etc. do for their own families — see stack.yaml's
// metrics doc comment.
const isCustom = computed(() => props.metric.type === 'custom')
const label = computed(() => (isCustom.value ? props.metric.name : props.metric.type.toUpperCase()))
const unit = computed(() => (isCustom.value ? (props.metric.unit ?? '') : ''))

// Some readings are a state, not a quantity: a sync status, an up/down. A
// query can only return numbers, so `states:` maps each number the query can
// produce to the words for it and how alarming it is — which keeps the
// encoding (and what it means) in the spec, next to the query that chose it.
const state = computed(() =>
  isCustom.value && value.value !== null ? props.metric.states?.[value.value] : null
)
const color = computed(() => {
  if (!isCustom.value || value.value === null) return null
  if (props.metric.states) return severityColor(state.value?.severity)
  return customMetricColor(value.value, props.metric.thresholds)
})

// A metric measured in seconds is a duration, so it's shown as one rather
// than as a raw count that has to be divided in your head — see
// formatDuration. Every other unit is still just appended to the figure.
// Two decimals suits a rate or a percentage, but not a count of things —
// `decimals:` lets a custom metric say which it is.
const decimals = computed(() => (isCustom.value ? (props.metric.decimals ?? 2) : 2))
// Some readings are only worth a badge once they're high enough to mean
// something: a restart count is noise at 0, and how close a deployment is to
// its ceiling doesn't matter until it's close. `hideBelow:` is where that
// starts, and the row comes and goes on its own — the same treatment
// SolrBadge gives an idle handler. Compared against the rounded figure, so
// it matches what would have been on screen, and never against `null`:
// still loading, or a fetch that failed, is not a reading.
const isEmpty = computed(() => {
  // An `optional:` metric with nothing to report renders no chip at all, but
  // its row still holds a line's height — so the row has to go too, or a
  // deployment with no autoscaler and no limits shows as blank lines.
  if (status.value !== 'loading' && value.value === null) return !!props.metric.optional
  if (props.metric.hideBelow === undefined || value.value === null) return false
  return Number(value.value.toFixed(decimals.value)) < props.metric.hideBelow
})
watch(isEmpty, (val) => emit('empty-change', val), { immediate: true })

const display = computed(() => {
  if (value.value === null) return null
  // An unmapped number is shown as itself rather than swallowed: the query
  // produced a reading the spec didn't anticipate, which is worth seeing.
  if (props.metric.states) return state.value?.label ?? `? (${value.value})`
  if (isCustom.value && props.metric.unit === 's') return formatDuration(value.value)
  return `${value.value.toFixed(decimals.value)}${unit.value}`
})
</script>

<template>
  <div
    class="metric-badge"
    :class="{ 'metric-stale': isStale }"
    :title="status === 'error' ? `fetch failed: ${errorMessage}` : resolveMetricQuery(metric, resourceId)"
  >
    <span v-if="status === 'loading'" class="metric-badge__value metric-badge__value--loading">…</span>
    <span
      v-else-if="value !== null"
      class="metric-badge__value"
      :class="{ 'metric-badge__value--ok': !isCustom, 'metric-badge__value--plain': isCustom && color?.plain }"
      :style="color && !color.plain ? { color: color.color, background: color.background } : null"
    >
      {{ label }} {{ display }}
    </span>
    <!-- `optional:` marks a metric that legitimately doesn't exist for every
         entity its filter matches (a deployment with no autoscaler has no
         ceiling), so there's nothing wrong to report when it returns no
         data — as opposed to a metric that should be there and isn't. -->
    <span v-else-if="!metric.optional" class="metric-badge__value metric-badge__value--error">api unreachable?</span>
  </div>
</template>

<style scoped>
.metric-badge {
  display: flex;
  align-items: center;
}

.metric-badge__value {
  font-size: 0.55rem;
  font-weight: 700;
  padding: 1px 4px;
  border-radius: 4px;
  white-space: nowrap;
}

.metric-badge__value--loading {
  color: #94a3b8;
}

.metric-badge__value--ok {
  color: #15803d;
  background: #dcfce7;
}

.metric-badge__value--error {
  color: #b91c1c;
  background: #fee2e2;
}

/* A `custom` metric's normal/healthy tier — same idea as CpuBadge's
   `--plain` chip: unbolded and uncolored, so a badge only draws the eye
   once there's actually something to look at. */
.metric-badge__value--plain {
  font-weight: 400;
}
</style>
