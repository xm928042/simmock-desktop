<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertTriangle } from 'lucide-vue-next'
import type { LoadProfileSpec } from '../../types/contracts.ts'
import { buildLoadProfileCurve, formatLoadDuration } from '../../utils/loadDraft.ts'

const props = defineProps<{
  profile: LoadProfileSpec
}>()

const { t } = useI18n()

const VIEW_W = 460
const VIEW_H = 186
const PAD_LEFT = 54
const PAD_RIGHT = 16
const PAD_TOP = 16
const PAD_BOTTOM = 28
const PLOT_W = VIEW_W - PAD_LEFT - PAD_RIGHT
const PLOT_H = VIEW_H - PAD_TOP - PAD_BOTTOM

const curve = computed(() => buildLoadProfileCurve(props.profile))

function toX(second: number, totalSeconds: number): number {
  const denom = Math.max(1, totalSeconds)
  return PAD_LEFT + (Math.max(0, Math.min(denom, second)) / denom) * PLOT_W
}

function toY(value: number, maxValue: number): number {
  const denom = Math.max(1, maxValue)
  return PAD_TOP + PLOT_H - (Math.max(0, Math.min(denom, value)) / denom) * PLOT_H
}

const coords = computed(() => {
  const c = curve.value
  return c.points.map((pt) => ({
    x: toX(pt.second, c.totalSeconds),
    y: toY(pt.value, c.maxValue),
    second: pt.second,
    value: pt.value,
  }))
})

const polylinePoints = computed(() =>
  coords.value.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' '),
)

const areaPoints = computed(() => {
  const pts = coords.value
  if (pts.length === 0) return ''
  const baseY = (PAD_TOP + PLOT_H).toFixed(1)
  const firstX = pts[0].x.toFixed(1)
  const lastX = pts[pts.length - 1].x.toFixed(1)
  const middle = pts.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ')
  return `${firstX},${baseY} ${middle} ${lastX},${baseY}`
})

const stageBreakXs = computed<number[]>(() => {
  const c = curve.value
  if (c.points.length <= 2) return []
  const seen = new Set<number>()
  const out: number[] = []
  for (const pt of c.points) {
    if (pt.second <= 0 || pt.second >= c.totalSeconds) continue
    if (seen.has(pt.second)) continue
    seen.add(pt.second)
    out.push(toX(pt.second, c.totalSeconds))
  }
  return out
})

function formatCompactY(value: number): string {
  if (!Number.isFinite(value)) return '0'
  if (value >= 1_000_000) {
    const m = value / 1_000_000
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`
  }
  if (value >= 1000) {
    const k = value / 1000
    return Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`
  }
  return String(value)
}

const yGridLines = computed(() => {
  const maxVal = curve.value.maxValue
  const midVal = Math.round(maxVal / 2)
  const unitLabel = curve.value.yAxisUnit === 'RPS' ? t('load.unitRps') : t('load.unitVu')
  return [
    { y: PAD_TOP, label: `${formatCompactY(maxVal)} ${unitLabel}` },
    { y: PAD_TOP + PLOT_H / 2, label: formatCompactY(midVal) },
    { y: PAD_TOP + PLOT_H, label: '0' },
  ]
})

const xTicks = computed(() => {
  const total = curve.value.totalSeconds
  if (total <= 1) {
    return [
      { x: PAD_LEFT, label: '0s', anchor: 'start' as const },
      { x: PAD_LEFT + PLOT_W, label: formatLoadDuration(total), anchor: 'end' as const },
    ]
  }
  const mid = Math.round(total / 2)
  return [
    { x: PAD_LEFT, label: '0s', anchor: 'start' as const },
    { x: PAD_LEFT + PLOT_W / 2, label: formatLoadDuration(mid), anchor: 'middle' as const },
    { x: PAD_LEFT + PLOT_W, label: formatLoadDuration(total), anchor: 'end' as const },
  ]
})

const peakTargetLabel = computed(() => {
  const unitLabel = curve.value.yAxisUnit === 'RPS' ? t('load.unitRps') : t('load.unitVu')
  return `${curve.value.maxValue} ${unitLabel}`
})
</script>

<template>
  <div class="sm-load-chart-card" data-testid="load-profile-preview-chart">
    <div class="profile-chart-head">
      <span class="profile-chart-title">{{ t('load.curvePreviewTitle') }}</span>
      <div class="profile-chart-badges">
        <span class="sm-pill-badge sm-mono">
          {{ t('load.curveTotalDuration') }}: {{ formatLoadDuration(curve.totalSeconds) }}
        </span>
        <span class="sm-pill-badge sm-pill-badge--accent sm-mono">
          {{ t('load.curvePeakTarget') }}: {{ peakTargetLabel }}
        </span>
      </div>
    </div>

    <div
      v-if="curve.mixedAxes"
      class="sm-pill-badge sm-pill-badge--warning mixed-axes-pill"
      data-testid="load-profile-mixed-axes-warning"
    >
      <AlertTriangle :size="11" />
      <span>{{ t('load.curveMixedAxesWarn') }}</span>
    </div>

    <svg
      class="sm-load-chart-svg"
      :viewBox="`0 0 ${VIEW_W} ${VIEW_H}`"
      role="img"
      :aria-label="t('load.curvePreviewTitle')"
    >
      <!-- Horizontal grid lines and Y-axis labels -->
      <g v-for="(grid, idx) in yGridLines" :key="`y-${idx}`">
        <line
          :x1="PAD_LEFT"
          :y1="grid.y"
          :x2="VIEW_W - PAD_RIGHT"
          :y2="grid.y"
          :class="idx === yGridLines.length - 1 ? 'sm-chart-axis-line' : 'sm-chart-grid-line'"
        />
        <text
          :x="PAD_LEFT - 6"
          :y="grid.y + 3"
          text-anchor="end"
          class="sm-chart-axis-text"
        >
          {{ grid.label }}
        </text>
      </g>

      <!-- Left Y-axis spine -->
      <line
        :x1="PAD_LEFT"
        :y1="PAD_TOP"
        :x2="PAD_LEFT"
        :y2="PAD_TOP + PLOT_H"
        class="sm-chart-axis-line"
      />

      <!-- Stage break vertical guide lines -->
      <line
        v-for="(bx, idx) in stageBreakXs"
        :key="`brk-${idx}`"
        :x1="bx"
        :y1="PAD_TOP"
        :x2="bx"
        :y2="PAD_TOP + PLOT_H"
        class="sm-chart-stage-line"
      />

      <!-- Area fill under curve -->
      <polygon v-if="areaPoints" :points="areaPoints" class="sm-chart-area-accent" />

      <!-- Load curve polyline -->
      <polyline
        v-if="polylinePoints"
        :points="polylinePoints"
        class="sm-chart-line sm-chart-series--rps"
      />

      <!-- Vertex markers -->
      <circle
        v-for="(pt, idx) in coords"
        :key="`pt-${idx}`"
        :cx="pt.x"
        :cy="pt.y"
        r="3"
        class="sm-chart-dot--rps"
      />

      <!-- X-axis time labels -->
      <text
        v-for="(xt, idx) in xTicks"
        :key="`x-${idx}`"
        :x="xt.x"
        :y="VIEW_H - 8"
        :text-anchor="xt.anchor"
        class="sm-chart-axis-text"
      >
        {{ xt.label }}
      </text>
    </svg>
  </div>
</template>

<style scoped>
.profile-chart-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.profile-chart-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.profile-chart-badges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.mixed-axes-pill {
  align-self: flex-start;
  height: auto;
  padding: 4px 8px;
  white-space: normal;
  line-height: 1.35;
}
</style>
