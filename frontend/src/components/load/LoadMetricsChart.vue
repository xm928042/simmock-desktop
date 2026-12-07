<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Activity } from 'lucide-vue-next'
import type { LoadTimeseriesPoint, MetricsTick } from '../../types/host.ts'
import { formatLoadDuration } from '../../utils/loadDraft.ts'

const props = defineProps<{
  mode: 'live' | 'report'
  ticks?: MetricsTick[]
  points?: LoadTimeseriesPoint[]
}>()

const { t } = useI18n()

const VIEW_W = 560
const VIEW_H = 188
const PAD_LEFT = 46
const PAD_RIGHT = 44
const PAD_TOP = 14
const PAD_BOTTOM = 26
const PLOT_W = VIEW_W - PAD_LEFT - PAD_RIGHT
const PLOT_H = VIEW_H - PAD_TOP - PAD_BOTTOM

interface NormalizedSample {
  timeLabel: string
  rps: number
  activeVus: number
  p50Ms: number | null
  p90Ms: number | null
  p95Ms: number | null
  p99Ms: number
  errorsDelta: number
  errorsDisplay: number
}

const hoveredIdx = ref<number | null>(null)
const pinnedIdx = ref<number | null>(null)

function formatElapsedMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s'
  const sec = ms / 1000
  if (sec < 10 && Math.abs(sec - Math.round(sec)) >= 0.05) {
    return `${sec.toFixed(1)}s`
  }
  return formatLoadDuration(Math.round(sec))
}

function formatAxisNumber(val: number): string {
  if (!Number.isFinite(val)) return '0'
  if (val >= 1000) return `${(val / 1000).toFixed(1)}k`
  if (Number.isInteger(val) || val >= 10) return String(Math.round(val))
  return val.toFixed(1)
}

const samples = computed<NormalizedSample[]>(() => {
  if (props.mode === 'live') {
    const raw = props.ticks ?? []
    let prevFailed = 0
    return raw.map((tick, idx) => {
      const failed = Number.isFinite(tick.requests_failed) ? Math.max(0, tick.requests_failed) : 0
      const delta = idx === 0 ? failed : failed >= prevFailed ? failed - prevFailed : failed
      prevFailed = failed
      return {
        timeLabel: formatElapsedMs(tick.elapsed_ms),
        rps: Number.isFinite(tick.rps) ? tick.rps : 0,
        activeVus: Number.isFinite(tick.active_vus) ? tick.active_vus : 0,
        p50Ms: Number.isFinite(tick.p50_ms) ? tick.p50_ms : 0,
        p90Ms: Number.isFinite(tick.p90_ms) ? tick.p90_ms : 0,
        p95Ms: Number.isFinite(tick.p95_ms) ? tick.p95_ms : 0,
        p99Ms: Number.isFinite(tick.p99_ms) ? tick.p99_ms : 0,
        errorsDelta: Math.max(0, delta),
        errorsDisplay: Math.max(0, failed),
      }
    })
  }

  const rawPts = props.points ?? []
  return rawPts.map((pt) => ({
    timeLabel: formatLoadDuration(pt.second),
    rps: Number.isFinite(pt.rps) ? pt.rps : 0,
    activeVus: Number.isFinite(pt.active_vus) ? pt.active_vus : 0,
    p50Ms: null,
    p90Ms: null,
    p95Ms: null,
    p99Ms: Number.isFinite(pt.p99_ms) ? pt.p99_ms : 0,
    errorsDelta: Math.max(0, Number.isFinite(pt.errors) ? pt.errors : 0),
    errorsDisplay: Math.max(0, Number.isFinite(pt.errors) ? pt.errors : 0),
  }))
})

watch(
  () => samples.value.length,
  (len) => {
    if (pinnedIdx.value !== null && pinnedIdx.value >= len) {
      pinnedIdx.value = null
    }
    if (hoveredIdx.value !== null && hoveredIdx.value >= len) {
      hoveredIdx.value = null
    }
  },
)

const activeIndex = computed<number | null>(() => {
  const len = samples.value.length
  if (len === 0) return null
  if (hoveredIdx.value !== null && hoveredIdx.value >= 0 && hoveredIdx.value < len) {
    return hoveredIdx.value
  }
  if (pinnedIdx.value !== null && pinnedIdx.value >= 0 && pinnedIdx.value < len) {
    return pinnedIdx.value
  }
  return len - 1
})

const activeSample = computed<NormalizedSample | null>(() => {
  if (activeIndex.value === null) return null
  return samples.value[activeIndex.value] ?? null
})

function sampleX(idx: number, total: number): number {
  if (total <= 1) return PAD_LEFT + PLOT_W / 2
  return PAD_LEFT + (idx / (total - 1)) * PLOT_W
}

function valueY(val: number, maxVal: number): number {
  const denom = Math.max(1e-6, maxVal)
  const clamped = Math.max(0, Math.min(denom, val))
  return PAD_TOP + PLOT_H - (clamped / denom) * PLOT_H
}

function buildPolyline(values: number[], maxVal: number): string {
  const total = values.length
  if (total === 0) return ''
  return values
    .map((val, idx) => `${sampleX(idx, total).toFixed(1)},${valueY(val, maxVal).toFixed(1)}`)
    .join(' ')
}

const maxRps = computed(() =>
  samples.value.reduce((m, s) => (s.rps > m ? s.rps : m), 1),
)
const maxVus = computed(() =>
  samples.value.reduce((m, s) => (s.activeVus > m ? s.activeVus : m), 1),
)
const maxLatency = computed(() => {
  let maxVal = 1
  for (const s of samples.value) {
    if (s.p99Ms > maxVal) maxVal = s.p99Ms
    if (s.p95Ms !== null && s.p95Ms > maxVal) maxVal = s.p95Ms
    if (s.p90Ms !== null && s.p90Ms > maxVal) maxVal = s.p90Ms
    if (s.p50Ms !== null && s.p50Ms > maxVal) maxVal = s.p50Ms
  }
  return maxVal
})
const maxErrors = computed(() =>
  samples.value.reduce((m, s) => (s.errorsDelta > m ? s.errorsDelta : m), 1),
)

const rpsPolyline = computed(() =>
  buildPolyline(
    samples.value.map((s) => s.rps),
    maxRps.value,
  ),
)

const rpsAreaPoints = computed(() => {
  const list = samples.value
  if (list.length <= 1) return ''
  const baseY = (PAD_TOP + PLOT_H).toFixed(1)
  const firstX = sampleX(0, list.length).toFixed(1)
  const lastX = sampleX(list.length - 1, list.length).toFixed(1)
  return `${firstX},${baseY} ${rpsPolyline.value} ${lastX},${baseY}`
})

const vusPolyline = computed(() =>
  buildPolyline(
    samples.value.map((s) => s.activeVus),
    maxVus.value,
  ),
)

const p50Polyline = computed(() => {
  if (props.mode !== 'live') return ''
  return buildPolyline(
    samples.value.map((s) => s.p50Ms ?? 0),
    maxLatency.value,
  )
})

const p90Polyline = computed(() => {
  if (props.mode !== 'live') return ''
  return buildPolyline(
    samples.value.map((s) => s.p90Ms ?? 0),
    maxLatency.value,
  )
})

const p95Polyline = computed(() => {
  if (props.mode !== 'live') return ''
  return buildPolyline(
    samples.value.map((s) => s.p95Ms ?? 0),
    maxLatency.value,
  )
})

const p99Polyline = computed(() =>
  buildPolyline(
    samples.value.map((s) => s.p99Ms),
    maxLatency.value,
  ),
)

const errorsPolyline = computed(() => {
  if (props.mode !== 'report') return ''
  return buildPolyline(
    samples.value.map((s) => s.errorsDelta),
    maxErrors.value,
  )
})

const errorMarkers = computed(() => {
  const list = samples.value
  const total = list.length
  const out: Array<{ x: number; y: number; count: number }> = []
  list.forEach((s, idx) => {
    if (s.errorsDelta <= 0) return
    const x = sampleX(idx, total)
    const y =
      props.mode === 'report'
        ? valueY(s.errorsDelta, maxErrors.value)
        : valueY(s.p99Ms, maxLatency.value)
    out.push({ x, y, count: s.errorsDelta })
  })
  return out
})

const throughputYGrid = computed(() => {
  const rMax = maxRps.value
  const vMax = maxVus.value
  return [
    { y: PAD_TOP, left: `${formatAxisNumber(rMax)}`, right: `${formatAxisNumber(vMax)}` },
    {
      y: PAD_TOP + PLOT_H / 2,
      left: `${formatAxisNumber(rMax / 2)}`,
      right: `${formatAxisNumber(vMax / 2)}`,
    },
    { y: PAD_TOP + PLOT_H, left: '0', right: '0' },
  ]
})

const latencyYGrid = computed(() => {
  const lMax = maxLatency.value
  const eMax = maxErrors.value
  return [
    {
      y: PAD_TOP,
      left: `${formatAxisNumber(lMax)}ms`,
      right: props.mode === 'report' ? `${formatAxisNumber(eMax)}` : '',
    },
    {
      y: PAD_TOP + PLOT_H / 2,
      left: `${formatAxisNumber(lMax / 2)}`,
      right: props.mode === 'report' ? `${formatAxisNumber(eMax / 2)}` : '',
    },
    { y: PAD_TOP + PLOT_H, left: '0', right: props.mode === 'report' ? '0' : '' },
  ]
})

const xAxisTicks = computed(() => {
  const list = samples.value
  if (list.length === 0) return []
  if (list.length === 1) {
    return [{ x: PAD_LEFT + PLOT_W / 2, label: list[0].timeLabel, anchor: 'middle' as const }]
  }
  if (list.length === 2) {
    return [
      { x: PAD_LEFT, label: list[0].timeLabel, anchor: 'start' as const },
      { x: PAD_LEFT + PLOT_W, label: list[1].timeLabel, anchor: 'end' as const },
    ]
  }
  const midIdx = Math.floor((list.length - 1) / 2)
  return [
    { x: PAD_LEFT, label: list[0].timeLabel, anchor: 'start' as const },
    { x: sampleX(midIdx, list.length), label: list[midIdx].timeLabel, anchor: 'middle' as const },
    { x: PAD_LEFT + PLOT_W, label: list[list.length - 1].timeLabel, anchor: 'end' as const },
  ]
})

const activeCrosshairX = computed<number | null>(() => {
  if (activeIndex.value === null) return null
  return sampleX(activeIndex.value, samples.value.length)
})

function resolveIndexFromPointer(event: MouseEvent): number | null {
  const len = samples.value.length
  if (len === 0) return null
  if (len === 1) return 0
  const target = event.currentTarget as SVGSVGElement | null
  if (!target) return null
  const rect = target.getBoundingClientRect()
  if (rect.width <= 0) return null
  const svgX = ((event.clientX - rect.left) / rect.width) * VIEW_W
  const ratio = Math.max(0, Math.min(1, (svgX - PAD_LEFT) / PLOT_W))
  return Math.round(ratio * (len - 1))
}

function handlePointerMove(event: MouseEvent): void {
  hoveredIdx.value = resolveIndexFromPointer(event)
}

function handlePointerLeave(): void {
  hoveredIdx.value = null
}

function handlePointerClick(event: MouseEvent): void {
  const idx = resolveIndexFromPointer(event)
  if (idx === null) return
  pinnedIdx.value = pinnedIdx.value === idx ? null : idx
}
</script>

<template>
  <div class="sm-metrics-charts-root" data-testid="load-metrics-charts">
    <div v-if="samples.length < 1" class="sm-load-chart-card sm-empty-state chart-empty">
      <Activity :size="22" class="empty-icon" />
      <strong class="empty-title">{{ t('load.chartEmptyTitle') }}</strong>
      <span class="empty-desc">{{ t('load.chartEmptyDesc') }}</span>
    </div>

    <template v-else>
      <!-- Hover / Selected Sample Readout Bar -->
      <div v-if="activeSample" class="readout-bar" data-testid="load-metrics-readout">
        <div class="readout-items">
          <span class="sm-pill-badge sm-mono">
            {{ t('load.readoutTime') }}: {{ activeSample.timeLabel }}
          </span>
          <span class="readout-chip sm-mono">
            <span class="sm-chart-swatch sm-chart-swatch--dot sm-chart-swatch--rps" />
            <span>{{ t('load.legendRps') }}: {{ activeSample.rps.toFixed(1) }}</span>
          </span>
          <span class="readout-chip sm-mono">
            <span class="sm-chart-swatch sm-chart-swatch--dot sm-chart-swatch--vus" />
            <span>{{ t('load.legendActiveVus') }}: {{ activeSample.activeVus }}</span>
          </span>
          <template v-if="mode === 'live'">
            <span class="readout-chip sm-mono">
              <span class="sm-chart-swatch sm-chart-swatch--dot sm-chart-swatch--p50" />
              <span>P50: {{ (activeSample.p50Ms ?? 0).toFixed(1) }}ms</span>
            </span>
            <span class="readout-chip sm-mono">
              <span class="sm-chart-swatch sm-chart-swatch--dot sm-chart-swatch--p90" />
              <span>P90: {{ (activeSample.p90Ms ?? 0).toFixed(1) }}ms</span>
            </span>
            <span class="readout-chip sm-mono">
              <span class="sm-chart-swatch sm-chart-swatch--dot sm-chart-swatch--p95" />
              <span>P95: {{ (activeSample.p95Ms ?? 0).toFixed(1) }}ms</span>
            </span>
          </template>
          <span class="readout-chip sm-mono">
            <span class="sm-chart-swatch sm-chart-swatch--dot sm-chart-swatch--p99" />
            <span>P99: {{ activeSample.p99Ms.toFixed(1) }}ms</span>
          </span>
          <span
            class="readout-chip sm-mono"
            :class="{ 'readout-chip--danger': activeSample.errorsDisplay > 0 }"
          >
            <span class="sm-chart-swatch sm-chart-swatch--dot sm-chart-swatch--errors" />
            <span>{{ t('load.readoutFailed') }}: {{ activeSample.errorsDisplay }}</span>
          </span>
        </div>
        <span class="readout-hint">{{ t('load.readoutHint') }}</span>
      </div>

      <div class="dual-charts-grid">
        <!-- Chart 1: Throughput (RPS) + Active VUs -->
        <div class="sm-load-chart-card" data-testid="load-chart-throughput">
          <div class="chart-card-head">
            <span class="chart-card-title">{{ t('load.chartThroughputTitle') }}</span>
            <div class="sm-chart-legend">
              <span class="sm-chart-legend-item">
                <span class="sm-chart-swatch sm-chart-swatch--rps" />
                <span>{{ t('load.legendRps') }}</span>
              </span>
              <span class="sm-chart-legend-item">
                <span class="sm-chart-swatch sm-chart-swatch--vus" />
                <span>{{ t('load.legendActiveVus') }}</span>
              </span>
            </div>
          </div>

          <svg
            class="sm-load-chart-svg"
            :viewBox="`0 0 ${VIEW_W} ${VIEW_H}`"
            role="img"
            :aria-label="t('load.chartThroughputTitle')"
            @mousemove="handlePointerMove"
            @mouseleave="handlePointerLeave"
            @click="handlePointerClick"
          >
            <g v-for="(grid, idx) in throughputYGrid" :key="`tg-${idx}`">
              <line
                :x1="PAD_LEFT"
                :y1="grid.y"
                :x2="VIEW_W - PAD_RIGHT"
                :y2="grid.y"
                :class="idx === throughputYGrid.length - 1 ? 'sm-chart-axis-line' : 'sm-chart-grid-line'"
              />
              <text
                :x="PAD_LEFT - 6"
                :y="grid.y + 3"
                text-anchor="end"
                class="sm-chart-axis-text"
              >
                {{ grid.left }}
              </text>
              <text
                :x="VIEW_W - PAD_RIGHT + 6"
                :y="grid.y + 3"
                text-anchor="start"
                class="sm-chart-axis-text"
              >
                {{ grid.right }}
              </text>
            </g>

            <line
              :x1="PAD_LEFT"
              :y1="PAD_TOP"
              :x2="PAD_LEFT"
              :y2="PAD_TOP + PLOT_H"
              class="sm-chart-axis-line"
            />
            <line
              :x1="VIEW_W - PAD_RIGHT"
              :y1="PAD_TOP"
              :x2="VIEW_W - PAD_RIGHT"
              :y2="PAD_TOP + PLOT_H"
              class="sm-chart-axis-line"
            />

            <polygon v-if="rpsAreaPoints" :points="rpsAreaPoints" class="sm-chart-area-accent" />
            <polyline
              v-if="rpsPolyline"
              :points="rpsPolyline"
              class="sm-chart-line sm-chart-series--rps"
            />
            <polyline
              v-if="vusPolyline"
              :points="vusPolyline"
              class="sm-chart-line sm-chart-line--dashed sm-chart-series--vus"
            />

            <line
              v-if="activeCrosshairX !== null"
              :x1="activeCrosshairX"
              :y1="PAD_TOP"
              :x2="activeCrosshairX"
              :y2="PAD_TOP + PLOT_H"
              class="sm-chart-crosshair"
            />

            <template v-if="activeIndex !== null && activeSample">
              <circle
                :cx="sampleX(activeIndex, samples.length)"
                :cy="valueY(activeSample.rps, maxRps)"
                r="3.5"
                class="sm-chart-dot--rps"
              />
              <circle
                :cx="sampleX(activeIndex, samples.length)"
                :cy="valueY(activeSample.activeVus, maxVus)"
                r="3.5"
                class="sm-chart-dot--vus"
              />
            </template>

            <text
              v-for="(xt, idx) in xAxisTicks"
              :key="`tx-${idx}`"
              :x="xt.x"
              :y="VIEW_H - 8"
              :text-anchor="xt.anchor"
              class="sm-chart-axis-text"
            >
              {{ xt.label }}
            </text>
          </svg>
        </div>

        <!-- Chart 2: Latency Percentiles + Errors / Failed Markers -->
        <div class="sm-load-chart-card" data-testid="load-chart-latency">
          <div class="chart-card-head">
            <span class="chart-card-title">{{ t('load.chartLatencyTitle') }}</span>
            <div class="sm-chart-legend">
              <template v-if="mode === 'live'">
                <span class="sm-chart-legend-item">
                  <span class="sm-chart-swatch sm-chart-swatch--p50" />
                  <span>{{ t('load.legendP50') }}</span>
                </span>
                <span class="sm-chart-legend-item">
                  <span class="sm-chart-swatch sm-chart-swatch--p90" />
                  <span>{{ t('load.legendP90') }}</span>
                </span>
                <span class="sm-chart-legend-item">
                  <span class="sm-chart-swatch sm-chart-swatch--p95" />
                  <span>{{ t('load.legendP95') }}</span>
                </span>
              </template>
              <span class="sm-chart-legend-item">
                <span class="sm-chart-swatch sm-chart-swatch--p99" />
                <span>{{ t('load.legendP99') }}</span>
              </span>
              <span class="sm-chart-legend-item">
                <span class="sm-chart-swatch sm-chart-swatch--dot sm-chart-swatch--errors" />
                <span>
                  {{ mode === 'live' ? t('load.legendFailedMarkers') : t('load.legendErrors') }}
                </span>
              </span>
            </div>
          </div>

          <svg
            class="sm-load-chart-svg"
            :viewBox="`0 0 ${VIEW_W} ${VIEW_H}`"
            role="img"
            :aria-label="t('load.chartLatencyTitle')"
            @mousemove="handlePointerMove"
            @mouseleave="handlePointerLeave"
            @click="handlePointerClick"
          >
            <g v-for="(grid, idx) in latencyYGrid" :key="`lg-${idx}`">
              <line
                :x1="PAD_LEFT"
                :y1="grid.y"
                :x2="VIEW_W - PAD_RIGHT"
                :y2="grid.y"
                :class="idx === latencyYGrid.length - 1 ? 'sm-chart-axis-line' : 'sm-chart-grid-line'"
              />
              <text
                :x="PAD_LEFT - 6"
                :y="grid.y + 3"
                text-anchor="end"
                class="sm-chart-axis-text"
              >
                {{ grid.left }}
              </text>
              <text
                v-if="grid.right"
                :x="VIEW_W - PAD_RIGHT + 6"
                :y="grid.y + 3"
                text-anchor="start"
                class="sm-chart-axis-text"
              >
                {{ grid.right }}
              </text>
            </g>

            <line
              :x1="PAD_LEFT"
              :y1="PAD_TOP"
              :x2="PAD_LEFT"
              :y2="PAD_TOP + PLOT_H"
              class="sm-chart-axis-line"
            />
            <line
              v-if="mode === 'report'"
              :x1="VIEW_W - PAD_RIGHT"
              :y1="PAD_TOP"
              :x2="VIEW_W - PAD_RIGHT"
              :y2="PAD_TOP + PLOT_H"
              class="sm-chart-axis-line"
            />

            <template v-if="mode === 'live'">
              <polyline
                v-if="p50Polyline"
                :points="p50Polyline"
                class="sm-chart-line sm-chart-series--p50"
              />
              <polyline
                v-if="p90Polyline"
                :points="p90Polyline"
                class="sm-chart-line sm-chart-series--p90"
              />
              <polyline
                v-if="p95Polyline"
                :points="p95Polyline"
                class="sm-chart-line sm-chart-series--p95"
              />
            </template>

            <polyline
              v-if="p99Polyline"
              :points="p99Polyline"
              class="sm-chart-line sm-chart-series--p99"
            />

            <polyline
              v-if="mode === 'report' && errorsPolyline"
              :points="errorsPolyline"
              class="sm-chart-line sm-chart-line--dashed sm-chart-series--errors"
            />

            <circle
              v-for="(errPt, idx) in errorMarkers"
              :key="`err-${idx}`"
              :cx="errPt.x"
              :cy="errPt.y"
              r="3.5"
              class="sm-chart-error-marker"
            />

            <line
              v-if="activeCrosshairX !== null"
              :x1="activeCrosshairX"
              :y1="PAD_TOP"
              :x2="activeCrosshairX"
              :y2="PAD_TOP + PLOT_H"
              class="sm-chart-crosshair"
            />

            <template v-if="activeIndex !== null && activeSample">
              <circle
                v-if="mode === 'live' && activeSample.p50Ms !== null"
                :cx="sampleX(activeIndex, samples.length)"
                :cy="valueY(activeSample.p50Ms, maxLatency)"
                r="3"
                class="sm-chart-dot--p50"
              />
              <circle
                v-if="mode === 'live' && activeSample.p90Ms !== null"
                :cx="sampleX(activeIndex, samples.length)"
                :cy="valueY(activeSample.p90Ms, maxLatency)"
                r="3"
                class="sm-chart-dot--p90"
              />
              <circle
                v-if="mode === 'live' && activeSample.p95Ms !== null"
                :cx="sampleX(activeIndex, samples.length)"
                :cy="valueY(activeSample.p95Ms, maxLatency)"
                r="3"
                class="sm-chart-dot--p95"
              />
              <circle
                :cx="sampleX(activeIndex, samples.length)"
                :cy="valueY(activeSample.p99Ms, maxLatency)"
                r="3.5"
                class="sm-chart-dot--p99"
              />
            </template>

            <text
              v-for="(xt, idx) in xAxisTicks"
              :key="`lx-${idx}`"
              :x="xt.x"
              :y="VIEW_H - 8"
              :text-anchor="xt.anchor"
              class="sm-chart-axis-text"
            >
              {{ xt.label }}
            </text>
          </svg>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.sm-metrics-charts-root {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.chart-empty {
  padding: 28px 16px;
}

.empty-icon {
  color: var(--sm-wb-accent);
}

.empty-title {
  font-size: 13px;
  color: var(--sm-wb-text);
}

.empty-desc {
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
}

.readout-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
}

.readout-items {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.readout-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--sm-wb-text-regular);
}

.readout-chip--danger {
  color: var(--sm-wb-danger);
  font-weight: 600;
}

.readout-hint {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.dual-charts-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
  gap: 12px;
}

.chart-card-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.chart-card-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}
</style>
