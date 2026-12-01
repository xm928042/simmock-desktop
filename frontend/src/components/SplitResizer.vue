<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'

const props = withDefaults(
  defineProps<{
    orientation?: 'vertical' | 'horizontal'
    label?: string
  }>(),
  {
    orientation: 'vertical',
    label: 'Resize panel',
  },
)

const emit = defineEmits<{
  (e: 'resizeDelta', deltaPx: number): void
}>()

const dragging = ref(false)
let lastCoord = 0

function onPointerDown(ev: PointerEvent): void {
  dragging.value = true
  lastCoord = props.orientation === 'vertical' ? ev.clientX : ev.clientY
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp)
}

function onPointerMove(ev: PointerEvent): void {
  if (!dragging.value) return
  const nextCoord = props.orientation === 'vertical' ? ev.clientX : ev.clientY
  const delta = nextCoord - lastCoord
  if (delta !== 0) {
    lastCoord = nextCoord
    emit('resizeDelta', delta)
  }
}

function onPointerUp(): void {
  dragging.value = false
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', onPointerUp)
}

onBeforeUnmount(() => {
  onPointerUp()
})
</script>

<template>
  <div
    class="split-resizer"
    :class="[`split-resizer--${orientation}`, { 'is-dragging': dragging }]"
    role="separator"
    :aria-orientation="orientation"
    :aria-label="label"
    tabindex="0"
    @pointerdown="onPointerDown"
  />
</template>

<style scoped>
.split-resizer {
  flex-shrink: 0;
  position: relative;
  z-index: var(--sm-z-resizer);
  background-color: var(--sm-border);
  transition: background-color 140ms ease;
}

.split-resizer--vertical {
  width: 1px;
  height: 100%;
  cursor: col-resize;
}

.split-resizer--vertical::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: -3px;
  right: -3px;
}

.split-resizer--horizontal {
  height: 1px;
  width: 100%;
  cursor: row-resize;
}

.split-resizer--horizontal::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  top: -3px;
  bottom: -3px;
}

.split-resizer:hover,
.split-resizer.is-dragging {
  background-color: var(--sm-primary);
}
</style>
