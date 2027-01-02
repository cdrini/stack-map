import { ref } from 'vue'
import { basePrefix } from './apiBase.js'
import { REFRESH_INTERVAL_MS } from './liveRefresh.js'
import { effectiveRewindTime } from './rewind.js'

// How many metric fetches are outstanding right now, and how many the
// current batch started with — a cache hit never touches either (nothing's
// actually being requested), only a genuine pending network round trip
// does. MapView.vue's toolbar divides the two into a completed fraction
// for a circular progress indicator, rather than just a binary
// "refreshing or not". `pendingRequestTotal` resets to 0 once the count
// drains back to 0, so the next batch starts counting fresh instead of
// accumulating across refreshes.
export const pendingRequestTotal = ref(0)
export const pendingRequestCount = ref(0)

function trackPending() {
  pendingRequestCount.value++
  pendingRequestTotal.value++
}

function untrackPending() {
  pendingRequestCount.value--
  if (pendingRequestCount.value === 0) pendingRequestTotal.value = 0
}

// Substitutes `{{id}}` in a metric's `query` template with the id of
// whatever entity it's attached to — see the `metrics` doc comment at the
// top of stack.yaml.
export function resolveMetricQuery(metric, resourceId) {
  return metric.query.replaceAll('{{id}}', resourceId)
}

// Toggling "Group by server" unmounts every VmBox (and every CpuBadge/
// MemBadge inside it) and remounts a fresh set for the other layout —
// each one would otherwise re-fetch from scratch and show "…" until data
// comes back, even though the actual values are probably still current.
// A value already fetched within the last refresh window is reused
// instead of re-requested — it wouldn't have changed from a real refresh
// yet either. Keyed on (source, query) rather than resourceId since
// that's the actual unit of request/response; module-level so it survives
// component unmount/remount (this file is a singleton for the page).
// Failures are cached here too, same as successes — a resource with no
// data at all (e.g. a VM with no collectd agent) fails the exact same way
// on every retry, so without this every "Group by server" toggle (which
// remounts every badge) was re-firing, and re-failing, the same doomed
// request. A stuck error just rides out the same 30s window a stale
// success would; a manual page reload bypasses the cache entirely if
// something needs an immediate retry sooner than that.
const resultCache = new Map() // `${source}::${query}` -> { result, error, fetchedAt }

function cacheKey(source, query) {
  return `${source}::${query}`
}

// For the toolbar's manual refresh button — bypasses the 30s window
// entirely so a forced refresh actually re-fetches everything, rather than
// just re-triggering `load()` calls that immediately resolve from a cache
// that hasn't expired yet.
export function clearResultCache() {
  resultCache.clear()
}

// Every badge on the map calls fetchLatestMetric independently, but they
// mostly do it in synchronized bursts — everything fetches once on mount,
// then again together on every liveRefresh tick (they all watch the same
// refreshTick). With ~20 resources needing up to ~11 metrics each, that's
// 200+ individual requests per burst if sent one-by-one. Graphite's
// /render accepts multiple `target` params in one call, so this batches
// same-source calls that land within a short window into chunks of
// BATCH_SIZE instead — not all of them in a single request (a single
// 200-target call risks being slow enough to itself become the
// bottleneck, confirmed empirically: a 10-target call already took ~1s),
// but far fewer than one request per metric.
//
// Chunks are packed by resourceId (never split one resource's metrics
// across two requests) rather than sliced blindly in queue order — so a
// VM's CPU and RAM badges land in the same response and update together,
// instead of some fields refreshing a beat ahead of others depending on
// which chunk happened to catch them. A resource needing more than
// BATCH_SIZE metrics still gets one chunk to itself (kept whole rather
// than split, at the cost of exceeding the target size) rather than being
// torn across two requests.
const BATCH_SIZE = 10
const BATCH_WINDOW_MS = 50

let pendingBySource = new Map() // source -> [{ query, resourceId, resolve, reject }]
let flushTimer = null

function scheduleFlush() {
  if (flushTimer !== null) return
  flushTimer = setTimeout(flushBatches, BATCH_WINDOW_MS)
}

function chunkByResource(items, targetSize) {
  const byResource = new Map()
  for (const item of items) {
    if (!byResource.has(item.resourceId)) byResource.set(item.resourceId, [])
    byResource.get(item.resourceId).push(item)
  }

  const chunks = []
  let current = []
  for (const group of byResource.values()) {
    if (current.length > 0 && current.length + group.length > targetSize) {
      chunks.push(current)
      current = []
    }
    current.push(...group)
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

function flushBatches() {
  flushTimer = null
  const bySource = pendingBySource
  pendingBySource = new Map()

  for (const [source, items] of bySource) {
    for (const chunk of chunkByResource(items, BATCH_SIZE)) {
      fetchChunk(source, chunk)
    }
  }
}

async function fetchChunk(source, items) {
  const params = new URLSearchParams({ source })
  for (const item of items) params.append('query', item.query)

  // Which backend serves this chunk is the server's call, decided from the
  // `source` every item in it shares — see /api/metrics/latest.
  try {
    const res = await fetch(`${basePrefix}/api/metrics/latest?${params}`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const data = await res.json()
    for (const item of items) {
      const result = data[item.query]
      if (result) item.resolve(result)
      else item.reject(new Error(`no data for ${item.query}`))
    }
  } catch (e) {
    for (const item of items) item.reject(e)
  }
}

// A second caller asking for the exact same (source, query) while a fetch
// for it is already queued/in flight — e.g. the calibration pool's hidden
// pre-render of every VM/container box, mounted alongside the real one,
// whose badges ask for identical data at nearly the same moment — reuses
// that same pending promise instead of queuing a duplicate request, so
// every query only ever actually goes out once per refresh.
const inFlight = new Map() // cacheKey -> Promise

function fetchOne(source, query, resourceId) {
  const key = cacheKey(source, query)
  const cached = resultCache.get(key)
  if (cached && Date.now() - cached.fetchedAt < REFRESH_INTERVAL_MS) {
    return cached.error ? Promise.reject(cached.error) : Promise.resolve(cached.result)
  }

  const pending = inFlight.get(key)
  if (pending) return pending

  trackPending()
  const promise = new Promise((resolve, reject) => {
    if (!pendingBySource.has(source)) pendingBySource.set(source, [])
    pendingBySource.get(source).push({
      query,
      resourceId,
      resolve: (result) => {
        resultCache.set(key, { result, fetchedAt: Date.now() })
        inFlight.delete(key)
        untrackPending()
        resolve(result)
      },
      reject: (err) => {
        resultCache.set(key, { error: err, fetchedAt: Date.now() })
        inFlight.delete(key)
        untrackPending()
        reject(err)
      },
    })
    scheduleFlush()
  })
  inFlight.set(key, promise)
  return promise
}

// The point in `window` closest to `targetSeconds` (Graphite/Prometheus
// timestamps are Unix seconds) — used to answer "what was this metric at
// this past moment" from data already fetched for the live view, rather
// than firing a new request per rewind point. Assumes `window` is sorted
// oldest-to-newest (true of everything the backend returns today) but
// doesn't rely on it being contiguous — a plain linear scan for closest,
// not a binary search, since these windows are only tens of points long.
function pickAtTime(window, targetSeconds) {
  if (!window || window.length === 0) return null
  return window.reduce((closest, point) =>
    Math.abs(point.timestamp - targetSeconds) < Math.abs(closest.timestamp - targetSeconds) ? point : closest
  )
}

// Every composite family (fetchCpuMetrics, fetchRamMetrics, ...) calls
// this per raw metric and only ever reads the returned `value`/
// `timestamp` — applying rewind here, rather than in each of them, is
// what makes "rewind to an earlier time" apply everywhere for free. Falls
// back to the live latest point if the rewind target is outside what's
// been fetched (see rewind.js) rather than erroring — a stale rewind
// point that's since scrolled out of the trailing window degrades to
// "closest available", not a broken badge.
export async function fetchLatestMetric(metric, resourceId) {
  const result = await fetchOne(metric.source, resolveMetricQuery(metric, resourceId), resourceId)
  if (!effectiveRewindTime.value) return result
  const picked = pickAtTime(result.window, effectiveRewindTime.value.getTime() / 1000)
  return picked ? { ...result, value: picked.value, timestamp: picked.timestamp } : result
}

// `cpu-*`, `mem-*`/`swap-*`, and `disk-*` each render as one composite
// widget (CpuBadge.vue / MemBadge.vue / DiskBadge.vue) rather than one
// badge per raw metric — this splits a resource's full metrics list into
// those families plus everything else, so the caller can render each
// family once and hand whatever's left to the generic per-metric badge.
const CPU_METRIC_TYPES = new Set(['cpu-busy', 'cpu-idle', 'cpu-wait', 'cpu-steal'])
const RAM_METRIC_TYPES = new Set([
  'mem-total',
  'mem-available',
  'swap-total',
  'mem-used',
  'mem-free',
  'mem-cached',
  'mem-buffered',
  'mem-slab-recl',
  'mem-slab-unrecl',
  'swap-used',
  'swap-free',
])
const DISK_METRIC_TYPES = new Set(['disk-busy', 'disk-pending', 'disk-size', 'disk-avail'])
const HAPROXY_METRIC_TYPES = new Set([
  'haproxy-sessions',
  'haproxy-limit',
  'haproxy-queue',
  'haproxy-up',
  'haproxy-total',
])
const SOLR_METRIC_TYPES = new Set(['solr-request-rate', 'solr-error-rate', 'solr-timeout-rate'])

// Metrics that exist to be read, not displayed — their value is a constant
// and the content is in their labels (node_os_info). They're kept out of
// every family so no badge tries to render one; whoever wants them asks for
// them by type (see VmInfoModal).
const INFO_METRIC_TYPES = new Set(['os-info'])

export function infoMetric(metrics, type) {
  return metrics.find((m) => m.type === type)
}

// Identifies one metric within an entity's list. `type` alone doesn't: every
// self-describing metric is `type: custom`, so a deployment's five of them
// would share a key.
export function metricKey(metric) {
  return metric.type === 'custom' ? `custom:${metric.name}` : metric.type
}

// A metric that says how many of something there are, rather than how it's
// doing — `display: count` in the spec. It belongs in the header chip next
// to the name (see CountBadge), so it's pulled out of the badge rows here.
export function isCountMetric(metric) {
  return metric.display === 'count'
}

export function partitionMetricFamilies(metrics) {
  const countMetric = metrics.find(isCountMetric) ?? null
  const cpuMetrics = metrics.filter((m) => CPU_METRIC_TYPES.has(m.type))
  const ramMetrics = metrics.filter((m) => RAM_METRIC_TYPES.has(m.type))
  const diskMetrics = metrics.filter((m) => DISK_METRIC_TYPES.has(m.type))
  const haproxyMetrics = metrics.filter((m) => HAPROXY_METRIC_TYPES.has(m.type))
  const solrMetrics = metrics.filter((m) => SOLR_METRIC_TYPES.has(m.type))
  const otherMetrics = metrics.filter(
    (m) =>
      !CPU_METRIC_TYPES.has(m.type) &&
      !RAM_METRIC_TYPES.has(m.type) &&
      !DISK_METRIC_TYPES.has(m.type) &&
      !HAPROXY_METRIC_TYPES.has(m.type) &&
      !SOLR_METRIC_TYPES.has(m.type) &&
      !INFO_METRIC_TYPES.has(m.type) &&
      !isCountMetric(m)
  )
  return { countMetric, cpuMetrics, ramMetrics, diskMetrics, haproxyMetrics, solrMetrics, otherMetrics }
}

// A VM with multiple disks (see stack.yaml's `disks:` field) has its
// disk-busy/disk-pending metrics expanded once per device by spec.js's
// metricsFor, each tagged with a `disk` field — this regroups them back by
// device so each gets its own DiskBadge row instead of being shown as one
// conflated family, since disks on the same VM can have very different
// roles (e.g. data vs. WAL) that would be misleading to average together.
// Sorted by device name for a stable, predictable row order.
export function groupDiskMetricsByDisk(diskMetrics) {
  const byDisk = new Map()
  for (const m of diskMetrics) {
    const disk = m.disk ?? 'vda'
    if (!byDisk.has(disk)) byDisk.set(disk, [])
    byDisk.get(disk).push(m)
  }
  return [...byDisk.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([disk, metrics]) => ({ disk, metrics }))
}

// Same idea as groupDiskMetricsByDisk, for haproxy containers that front
// more than one backend pool (see stack.yaml's doc comment on `backend`) —
// groups this container's haproxy-* metrics back by backend so each pool
// gets its own HaproxyBadge row. Sorted by backend name for a stable order.
export function groupHaproxyMetricsByBackend(haproxyMetrics) {
  const byBackend = new Map()
  for (const m of haproxyMetrics) {
    if (!byBackend.has(m.backend)) byBackend.set(m.backend, [])
    byBackend.get(m.backend).push(m)
  }
  return [...byBackend.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([backend, metrics]) => ({ backend, metrics }))
}

// Same idea again, for a solr container's per-handler metrics (see
// stack.yaml's doc comment on `handler`) — groups back by handler
// (/select, /get, /update, ...) so each gets its own SolrBadge row.
// Ordered explicitly (not alphabetically) since these read best as
// "the endpoint users actually search with" first.
const SOLR_HANDLER_ORDER = ['/select', '/get', '/update', '/query', '/export', '/replication']
export function groupSolrMetricsByHandler(solrMetrics) {
  const byHandler = new Map()
  for (const m of solrMetrics) {
    if (!byHandler.has(m.handler)) byHandler.set(m.handler, [])
    byHandler.get(m.handler).push(m)
  }
  return [...byHandler.entries()]
    .sort(([a], [b]) => SOLR_HANDLER_ORDER.indexOf(a) - SOLR_HANDLER_ORDER.indexOf(b))
    .map(([handler, metrics]) => ({ handler, metrics }))
}

export const WAIT_THRESHOLD = 10 // % — above this, treat as disk/network-bound, not just "busy"
// Steal takes two steps rather than one: a few percent means the host is
// contended, while sustained double digits means this VM is being starved
// badly enough that its own numbers stop meaning much — worth the same red
// as a pegged CPU. Below the first step it isn't shown at all.
export const CPU_STEAL_TIERS = [
  { max: 5, plain: true, bar: '#cbd5e1' }, // not worth showing
  { max: 10, color: '#9a3412', background: '#ffedd5', bar: '#fb923c' }, // orange
  { max: Infinity, color: '#b91c1c', background: '#fee2e2', bar: '#ef4444' }, // red
]

export const STEAL_THRESHOLD = CPU_STEAL_TIERS[0].max

export function cpuStealColor(stealPercent) {
  return CPU_STEAL_TIERS.find((tier) => stealPercent < tier.max) ?? CPU_STEAL_TIERS.at(-1)
}

// Busy % comes in two shapes, because the two backends report it
// differently and both are in use: `cpu-idle` is what collectd has (there is
// no percent-busy, so the figure is inverted here), while `cpu-busy` is a
// query that already did that arithmetic — node_exporter's counters have to
// be turned into a percentage in PromQL anyway, so there's nothing left for
// this to invert. A resource needs one or the other; wait/steal are optional
// and read the same either way.
export function cpuBusyMetric(cpuMetrics) {
  return cpuMetrics.find((m) => m.type === 'cpu-idle' || m.type === 'cpu-busy')
}

export async function fetchCpuMetrics(cpuMetrics, resourceId) {
  const byType = Object.fromEntries(cpuMetrics.map((m) => [m.type, m]))
  const busyMetric = cpuBusyMetric(cpuMetrics)
  if (!busyMetric) throw new Error('neither cpu-idle nor cpu-busy configured for this resource')

  const [primary, wait, steal] = await Promise.allSettled([
    fetchLatestMetric(busyMetric, resourceId),
    byType['cpu-wait']
      ? fetchLatestMetric(byType['cpu-wait'], resourceId)
      : Promise.reject(new Error('cpu-wait not configured')),
    byType['cpu-steal']
      ? fetchLatestMetric(byType['cpu-steal'], resourceId)
      : Promise.reject(new Error('cpu-steal not configured')),
  ])

  if (primary.status !== 'fulfilled') {
    throw new Error(primary.reason instanceof Error ? primary.reason.message : String(primary.reason))
  }

  return {
    busy: busyMetric.type === 'cpu-idle' ? 100 - primary.value.value : primary.value.value,
    wait: wait.status === 'fulfilled' ? wait.value.value : null,
    waitElevated: wait.status === 'fulfilled' && wait.value.value > WAIT_THRESHOLD,
    steal: steal.status === 'fulfilled' ? steal.value.value : null,
    stealElevated: steal.status === 'fulfilled' && steal.value.value > STEAL_THRESHOLD,
  }
}

export const SWAP_THRESHOLD = 1 // % — collectd, unlike CPU, has no pre-aggregated memory %; any
// meaningful swapping is worth flagging even at low percentages, since it
// means real RAM pressure, not just "somewhat full"

const RAM_RAW_TYPES = ['mem-used', 'mem-free', 'mem-cached', 'mem-buffered', 'mem-slab-recl', 'mem-slab-unrecl']

// Resolves a metric to its value, or null if it isn't configured or didn't
// come back — the shape-detection below needs "do I have this" rather than
// an exception.
async function optionalValue(metric, resourceId) {
  if (!metric) return null
  try {
    return (await fetchLatestMetric(metric, resourceId)).value
  } catch {
    return null
  }
}

// The same three figures the badge shows, from whichever backend this
// resource is wired to.
//
// node_exporter reports the parts separately, so `mem-available` is asked
// for as free + cached + buffers + reclaimable slab rather than the kernel's
// own MemAvailable. That's deliberate: MemAvailable discounts page cache the
// kernel doubts it can reclaim, which reads several points busier, and the
// bare-metal servers have no node_exporter and stay on collectd — measuring
// the two differently would make them incomparable on the same map. Figured
// this way the two agree to the byte.
async function fetchRamTotals(byType, resourceId) {
  if (byType['mem-total'] && byType['mem-available']) {
    const [total, available, cached] = await Promise.all([
      optionalValue(byType['mem-total'], resourceId),
      optionalValue(byType['mem-available'], resourceId),
      optionalValue(byType['mem-cached'], resourceId),
    ])
    if (total === null || available === null) throw new Error('memory metrics unavailable for this resource')
    return { totalBytes: total, usedBytes: total - available, cachedBytes: cached }
  }

  if (!RAM_RAW_TYPES.every((type) => byType[type])) {
    throw new Error('memory metrics not fully configured for this resource')
  }
  const parts = await Promise.all(RAM_RAW_TYPES.map((type) => optionalValue(byType[type], resourceId)))
  if (parts.some((value) => value === null)) {
    throw new Error('memory metrics unavailable for this resource')
  }
  const [used, free, cached, buffered, slabRecl, slabUnrecl] = parts
  // cached/buffered/slab-recl are reclaimable — Linux hands them back
  // instantly under pressure, so they're excluded from "used" or every
  // healthy box would read as constantly ~90%+ full.
  return {
    totalBytes: used + free + cached + buffered + slabRecl + slabUnrecl,
    usedBytes: used + slabUnrecl,
    cachedBytes: cached,
  }
}

// Swap the same way: a total and a free from node_exporter, a used and a
// free from collectd.
async function fetchSwapPercent(byType, resourceId) {
  const free = await optionalValue(byType['swap-free'], resourceId)
  if (free === null) return null
  const total = byType['swap-total']
    ? await optionalValue(byType['swap-total'], resourceId)
    : await optionalValue(byType['swap-used'], resourceId).then((used) => (used === null ? null : used + free))
  if (total === null) return null
  return total > 0 ? ((total - free) / total) * 100 : 0
}

// `ramMetrics` is whatever subset of the mem-*/swap-* family this resource
// actually has (from partitionMetricFamilies). Two shapes are accepted, one
// per backend — see fetchRamTotals. swap-* is optional in both.
export async function fetchRamMetrics(ramMetrics, resourceId) {
  const byType = Object.fromEntries(ramMetrics.map((m) => [m.type, m]))
  const [totals, swapPercent] = await Promise.all([
    fetchRamTotals(byType, resourceId),
    fetchSwapPercent(byType, resourceId),
  ])

  return {
    busy: (totals.usedBytes / totals.totalBytes) * 100,
    usedBytes: totals.usedBytes,
    // Reclaimable (Linux hands it back instantly under pressure, hence
    // excluded from `used`/`busy` above), but still worth showing
    // separately — "free" alone undercounts how much RAM is actually
    // available in practice, since most of a healthy box's page cache
    // shows up here rather than as truly idle memory.
    cachedBytes: totals.cachedBytes,
    totalBytes: totals.totalBytes,
    swapPercent,
    swapElevated: swapPercent !== null && swapPercent > SWAP_THRESHOLD,
  }
}

export const PENDING_THRESHOLD = 1 // queued ops — above this, requests are actually backing up,
// not just an occasional single-op blip (healthy VMs sit at 0 essentially always)

// Absolute headroom, not a fill %, because the two say different things: a
// 98%-full 2TB data disk still has 40GB to work with, while a 90%-full 20GB
// root disk is nearly out. What actually breaks things (a failed write, a
// log that can't rotate, a package that can't unpack) is bytes remaining, so
// that's what's alarmed on — fill % is shown for context but left uncolored.
export const LOW_SPACE_BYTES = 2 * 1024 ** 3 // 2 GiB

// `diskMetrics` is whatever subset of disk-busy/disk-pending/disk-size/
// disk-avail this resource actually has (from partitionMetricFamilies).
//
// Unlike the other families here, none of these is individually required:
// this one spans two backends (collectd for I/O, node_exporter for
// capacity), so one being unreachable shouldn't cost us the readings the
// other is still serving perfectly well. Only a resource with nothing at
// all to report fails; anything else renders whatever it has.
export async function fetchDiskMetrics(diskMetrics, resourceId) {
  const byType = Object.fromEntries(diskMetrics.map((m) => [m.type, m]))
  const busyMetric = byType['disk-busy']

  const [ioTime, pending, size, avail] = await Promise.allSettled([
    busyMetric
      ? fetchLatestMetric(busyMetric, resourceId)
      : Promise.reject(new Error('disk-busy not configured')),
    byType['disk-pending']
      ? fetchLatestMetric(byType['disk-pending'], resourceId)
      : Promise.reject(new Error('disk-pending not configured')),
    byType['disk-size']
      ? fetchLatestMetric(byType['disk-size'], resourceId)
      : Promise.reject(new Error('disk-size not configured')),
    byType['disk-avail']
      ? fetchLatestMetric(byType['disk-avail'], resourceId)
      : Promise.reject(new Error('disk-avail not configured')),
  ])

  // node_exporter reports raw byte counters, not a percentage, so fill % is
  // derived here — the same shape as fetchRamMetrics computing one normalized
  // number from collectd's raw memory counters. Deriving it from these two
  // readings (rather than asking Prometheus for the percentage as a third
  // query) is also what lets the badge's tooltip show the bytes behind the
  // figure without them ever disagreeing with it.
  const haveCapacity = size.status === 'fulfilled' && avail.status === 'fulfilled' && size.value.value > 0
  const usedBytes = haveCapacity ? size.value.value - avail.value.value : null

  // The two figures this badge can lead with. Neither present means there's
  // genuinely nothing to show, which is an error; either one is enough. The
  // I/O failure is the one reported, since disk-busy is the metric every VM
  // is expected to have.
  if (ioTime.status !== 'fulfilled' && !haveCapacity) {
    const { reason } = ioTime
    throw new Error(reason instanceof Error ? reason.message : String(reason))
  }

  // disk_io_time.io_time is collectd's ms-of-I/O-per-second rate (0-1000),
  // i.e. the same thing `iostat %util` shows — divide by 10 for 0-100%.
  return {
    busy: ioTime.status === 'fulfilled' ? ioTime.value.value / 10 : null,
    pending: pending.status === 'fulfilled' ? pending.value.value : null,
    pendingElevated: pending.status === 'fulfilled' && pending.value.value > PENDING_THRESHOLD,
    fill: haveCapacity ? (usedBytes / size.value.value) * 100 : null,
    usedBytes,
    totalBytes: haveCapacity ? size.value.value : null,
    availBytes: avail.status === 'fulfilled' ? avail.value.value : null,
    availLow: avail.status === 'fulfilled' && avail.value.value < LOW_SPACE_BYTES,
  }
}

// queued requests — above this, the backend can't keep up with demand right
// now (healthy backends sit at 0 essentially always, same role as
// disk-pending)
const QUEUE_THRESHOLD = 0

// `haproxyMetrics` is whatever subset of haproxy-sessions/-limit/-queue/-up/
// -total this backend actually has (from groupHaproxyMetricsByBackend) —
// sessions and limit are required (they're what busy % is computed from);
// queue/up/total are optional.
export async function fetchHaproxyMetrics(haproxyMetrics, resourceId) {
  const byType = Object.fromEntries(haproxyMetrics.map((m) => [m.type, m]))
  const sessionsMetric = byType['haproxy-sessions']
  const limitMetric = byType['haproxy-limit']
  if (!sessionsMetric || !limitMetric) {
    throw new Error('haproxy-sessions/haproxy-limit not configured for this backend')
  }

  const [sessions, limit, queue, up, total] = await Promise.allSettled([
    fetchLatestMetric(sessionsMetric, resourceId),
    fetchLatestMetric(limitMetric, resourceId),
    byType['haproxy-queue']
      ? fetchLatestMetric(byType['haproxy-queue'], resourceId)
      : Promise.reject(new Error('haproxy-queue not configured')),
    byType['haproxy-up']
      ? fetchLatestMetric(byType['haproxy-up'], resourceId)
      : Promise.reject(new Error('haproxy-up not configured')),
    byType['haproxy-total']
      ? fetchLatestMetric(byType['haproxy-total'], resourceId)
      : Promise.reject(new Error('haproxy-total not configured')),
  ])

  if (sessions.status !== 'fulfilled' || limit.status !== 'fulfilled') {
    const failed = sessions.status !== 'fulfilled' ? sessions : limit
    throw new Error(failed.reason instanceof Error ? failed.reason.message : String(failed.reason))
  }

  const upCount = up.status === 'fulfilled' ? up.value.value : null
  const totalCount = total.status === 'fulfilled' ? total.value.value : null

  return {
    busy: (sessions.value.value / limit.value.value) * 100,
    sessions: sessions.value.value,
    queue: queue.status === 'fulfilled' ? queue.value.value : null,
    queueElevated: queue.status === 'fulfilled' && queue.value.value > QUEUE_THRESHOLD,
    up: upCount,
    total: totalCount,
    // Only flagged once both numbers are actually known — a missing metric
    // shouldn't read as "servers are down".
    healthDegraded: upCount !== null && totalCount !== null && upCount < totalCount,
  }
}

// Both turned out to have a small persistent background trickle even when
// healthy, rather than sitting at exact 0% the way disk-pending/
// haproxy-queue do — observed live at ~0.001-0.003% for errors and
// ~0.01-0.03% for timeouts across all three solr VMs. Each threshold is
// set with headroom above its own noise floor rather than sharing one
// number, since the two floors differ by roughly 10x. Worth revisiting
// with more data.
const ERROR_RATE_THRESHOLD = 0.01
const TIMEOUT_RATE_THRESHOLD = 0.1

function safePercent(part, whole) {
  return whole > 0 ? (part / whole) * 100 : 0
}

// `solrMetrics` is whatever subset of solr-request-rate/-error-rate/
// -timeout-rate this container actually has — request-rate is required
// (it's the denominator error/timeout are expressed as a % of); the other
// two are optional. Unlike the busy-% families, request rate itself isn't
// colored — more traffic isn't inherently bad, so it's shown as a plain
// figure and only the error/timeout %s (which do have a clear "healthy is
// near zero" direction) get call-outs.
export async function fetchSolrMetrics(solrMetrics, resourceId) {
  const byType = Object.fromEntries(solrMetrics.map((m) => [m.type, m]))
  const requestRateMetric = byType['solr-request-rate']
  if (!requestRateMetric) throw new Error('solr-request-rate not configured for this resource')

  const [requestRate, errorRate, timeoutRate] = await Promise.allSettled([
    fetchLatestMetric(requestRateMetric, resourceId),
    byType['solr-error-rate']
      ? fetchLatestMetric(byType['solr-error-rate'], resourceId)
      : Promise.reject(new Error('solr-error-rate not configured')),
    byType['solr-timeout-rate']
      ? fetchLatestMetric(byType['solr-timeout-rate'], resourceId)
      : Promise.reject(new Error('solr-timeout-rate not configured')),
  ])

  if (requestRate.status !== 'fulfilled') {
    throw new Error(requestRate.reason instanceof Error ? requestRate.reason.message : String(requestRate.reason))
  }

  const rps = requestRate.value.value
  const errorPercent = errorRate.status === 'fulfilled' ? safePercent(errorRate.value.value, rps) : null
  const timeoutPercent = timeoutRate.status === 'fulfilled' ? safePercent(timeoutRate.value.value, rps) : null

  return {
    requestsPerSecond: rps,
    errorPercent,
    errorElevated: errorPercent !== null && errorPercent > ERROR_RATE_THRESHOLD,
    timeoutPercent,
    timeoutElevated: timeoutPercent !== null && timeoutPercent > TIMEOUT_RATE_THRESHOLD,
  }
}

// Binary GiB (1024^3), matching how collectd/the kernel actually count RAM
// (what tools like `free`/`htop` show, even though they usually label it
// "GB") — not decimal/SI gigabytes.
export function formatGiB(bytes, decimals = 1) {
  return (bytes / 1024 ** 3).toFixed(decimals)
}

// Healthy → red as busy % climbs. CPU and RAM get different curves because
// they fail differently: CPU degrades gradually (queueing delay creeps up
// well before 100%), so a moderate threshold catches an early warning
// sign. RAM's danger is a hard cliff right near the top (OOM kill / swap)
// — 80-85% used is normal, healthy Linux behavior, not a problem — so it
// stays "healthy" much higher and only turns red close to the ceiling.
// The healthy tier is deliberately `plain` (no color/bold) rather than
// green — a badge should only draw the eye when there's something to
// look at, not for every normal reading.
// `color`/`background` dress a chip, where the text carries the meaning and
// the fill only tints behind it. `bar` is the same tier as a solid block
// with nothing on top, which needs to hold its own against white — see
// CpuExplainerModal's zone bars.
export const CPU_BUSY_TIERS = [
  { max: 60, plain: true, bar: '#cbd5e1' }, // healthy
  { max: 80, color: '#854d0e', background: '#fef9c3', bar: '#facc15' }, // yellow
  { max: 90, color: '#9a3412', background: '#ffedd5', bar: '#fb923c' }, // orange
  { max: Infinity, color: '#b91c1c', background: '#fee2e2', bar: '#ef4444' }, // red
]

export const RAM_BUSY_TIERS = [
  // Healthy reads as this app's own muted blue rather than slate, so that
  // in the memory modal — where the bar also carries a second segment for
  // page cache — the measured share is the one with the colour and the
  // borrowed share is the quiet grey beside it.
  { max: 80, plain: true, bar: '#7d9db8' }, // healthy
  { max: 90, color: '#854d0e', background: '#fef9c3', bar: '#facc15' }, // yellow
  { max: 95, color: '#9a3412', background: '#ffedd5', bar: '#fb923c' }, // orange
  { max: Infinity, color: '#b91c1c', background: '#fee2e2', bar: '#ef4444' }, // red
]

// Disk saturation causes immediate queueing/latency, same shape as CPU
// (not RAM's forgiving-until-the-cliff curve), so it shares CPU's
// thresholds rather than RAM's — kept as its own tier list, not a shared
// reference, so the two can be tuned independently later if warranted.
// Fill has no yellow step: a disk being mostly full is normal right up
// until it isn't, so there's nothing useful to say between "fine" and
// "getting close". Unlike the busy curves, the top of this one is about
// headroom running out rather than the disk working hard.
export const DISK_FILL_TIERS = [
  { max: 90, plain: true, bar: '#cbd5e1' }, // normal
  { max: 95, color: '#9a3412', background: '#ffedd5', bar: '#fb923c' }, // orange
  { max: Infinity, color: '#b91c1c', background: '#fee2e2', bar: '#ef4444' }, // red
]

export const DISK_BUSY_TIERS = [
  { max: 50, plain: true, bar: '#cbd5e1' }, // healthy
  { max: 75, color: '#854d0e', background: '#fef9c3', bar: '#facc15' }, // yellow
  { max: 90, color: '#9a3412', background: '#ffedd5', bar: '#fb923c' }, // orange
  { max: Infinity, color: '#b91c1c', background: '#fee2e2', bar: '#ef4444' }, // red
]

// Unverified first guess, not empirically tuned like the others — sessions
// vs. a configured limit is a saturation signal much like disk busy %, but
// we haven't yet seen what "normal" looks like in practice for these
// specific backends. Worth revisiting once this badge has been watched for
// a while.
const HAPROXY_SESSIONS_TIERS = [
  { max: 50, plain: true }, // healthy
  { max: 75, color: '#854d0e', background: '#fef9c3' }, // yellow
  { max: 90, color: '#9a3412', background: '#ffedd5' }, // orange
  { max: Infinity, color: '#b91c1c', background: '#fee2e2' }, // red
]

export function cpuBusyColor(busyPercent) {
  return CPU_BUSY_TIERS.find((tier) => busyPercent < tier.max) ?? CPU_BUSY_TIERS.at(-1)
}

export function ramBusyColor(busyPercent) {
  return RAM_BUSY_TIERS.find((tier) => busyPercent < tier.max) ?? RAM_BUSY_TIERS.at(-1)
}

export function diskFillColor(fillPercent) {
  return DISK_FILL_TIERS.find((tier) => fillPercent < tier.max) ?? DISK_FILL_TIERS.at(-1)
}

export function isDiskFillCritical(fillPercent) {
  return diskFillColor(fillPercent) === DISK_FILL_TIERS.at(-1)
}

export function diskBusyColor(busyPercent) {
  return DISK_BUSY_TIERS.find((tier) => busyPercent < tier.max) ?? DISK_BUSY_TIERS.at(-1)
}

export function haproxySessionsColor(busyPercent) {
  return HAPROXY_SESSIONS_TIERS.find((tier) => busyPercent < tier.max) ?? HAPROXY_SESSIONS_TIERS.at(-1)
}

// Whether a badge is showing the worst (red) tier of its own busy-%
// curve — checked by identity against that curve's own last entry rather
// than a re-typed threshold, so there's exactly one place (the tier list
// above) that defines what "red" means for each metric. Used to flag a
// VM's whole box border when any metric on it has gone critical, not just
// to color the individual chip.
export function isCpuBusyCritical(busyPercent) {
  return cpuBusyColor(busyPercent) === CPU_BUSY_TIERS.at(-1)
}

// Steal's top tier counts the same way: past it, this VM is being starved
// badly enough that its other readings stop describing anything it can
// actually do, which is worth flagging on the box as much as a pegged CPU.
export function isCpuStealCritical(stealPercent) {
  return cpuStealColor(stealPercent) === CPU_STEAL_TIERS.at(-1)
}

export function isRamBusyCritical(busyPercent) {
  return ramBusyColor(busyPercent) === RAM_BUSY_TIERS.at(-1)
}

export function isDiskBusyCritical(busyPercent) {
  return diskBusyColor(busyPercent) === DISK_BUSY_TIERS.at(-1)
}

export function isHaproxySessionsCritical(busyPercent) {
  return haproxySessionsColor(busyPercent) === HAPROXY_SESSIONS_TIERS.at(-1)
}

// The units a duration is broken into, largest first.
const DURATION_UNITS = [
  { suffix: 'd', seconds: 86400 },
  { suffix: 'h', seconds: 3600 },
  { suffix: 'm', seconds: 60 },
  { suffix: 's', seconds: 1 },
]

// A number of seconds as the one or two largest units that actually carry
// information — "45s", "1m 30s", "3h 5m", "2d 4h". A lag metric spans
// seconds to days, and nobody reads "10800.00s" as three hours.
//
// The smaller unit is dropped when it rounds to zero ("1h", not "1h 0m"),
// so a value is never padded with a component that says nothing. Below ten
// seconds a single decimal is kept, since that's the range where a
// fraction still changes what the number means.
export function formatDuration(seconds) {
  const sign = seconds < 0 ? '-' : ''
  const total = Math.abs(seconds)
  if (total < 10) return `${sign}${Number(total.toFixed(1))}s`

  const index = DURATION_UNITS.findIndex((u) => total >= u.seconds)
  const unit = DURATION_UNITS[index]
  const next = DURATION_UNITS[index + 1]
  const whole = Math.floor(total / unit.seconds)
  const remainder = next ? Math.floor((total - whole * unit.seconds) / next.seconds) : 0
  return remainder
    ? `${sign}${whole}${unit.suffix} ${remainder}${next.suffix}`
    : `${sign}${whole}${unit.suffix}`
}

// `type: custom` metrics (see stack.yaml's doc comment) carry their own
// warn/danger thresholds instead of this file hardcoding a per-type tier
// table the way every other family above does — this file has no way to
// know in advance what "healthy" means for an arbitrary future metric.
export function customMetricColor(value, thresholds) {
  if (!thresholds) return { plain: true }
  if (value >= thresholds.danger) return { color: '#b91c1c', background: '#fee2e2' } // red
  if (value >= thresholds.warn) return { color: '#854d0e', background: '#fef9c3' } // yellow
  return { plain: true } // normal
}

/**
 * The same three tiers as customMetricColor, for a metric whose reading is a
 * state rather than a magnitude (see a custom metric's `states:`): nothing
 * to compare against a threshold, so the spec names the tier outright.
 *
 * @param {string} [severity] - 'danger', 'warn', or absent for normal.
 * @returns {{plain: true}|{color: string, background: string}}
 */
export function severityColor(severity) {
  if (severity === 'danger') return { color: '#b91c1c', background: '#fee2e2' }
  if (severity === 'warn') return { color: '#854d0e', background: '#fef9c3' }
  return { plain: true }
}
