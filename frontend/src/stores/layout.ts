import { computed, ref } from 'vue'
import { defineStore } from 'pinia'

export type ContainerTier = 'compact' | 'standard' | 'wide' | 'ultrawide'
export type NavSection = 'apis' | 'debug' | 'logs' | 'settings'

export function computeContainerTier(widthPx: number): ContainerTier {
  if (widthPx < 1280) return 'compact'
  if (widthPx < 1600) return 'standard'
  if (widthPx < 2240) return 'wide'
  return 'ultrawide'
}

export function defaultSidebarWidthForTier(tier: ContainerTier): number {
  if (tier === 'compact') return 220
  if (tier === 'standard') return 260
  return 280
}

export function clampSidebarWidth(widthPx: number, tier: ContainerTier): number {
  const min = tier === 'compact' ? 180 : tier === 'standard' ? 200 : 220
  const max = tier === 'compact' ? 300 : tier === 'standard' ? 380 : 420
  return Math.max(min, Math.min(max, Math.round(widthPx)))
}

export function clampDrawerHeight(heightPx: number, viewportHeightPx: number): number {
  const maxAllowed = Math.max(180, Math.floor(viewportHeightPx * 0.4))
  return Math.max(140, Math.min(maxAllowed, Math.round(heightPx)))
}

export function maxVisibleServicePills(tier: ContainerTier): number {
  if (tier === 'compact') return 1
  if (tier === 'standard') return 2
  if (tier === 'wide') return 4
  return 6
}

export function computeVisibleServices<T extends { id: number }>(
  services: T[],
  tier: ContainerTier,
  activeId: number | null,
): { visible: T[]; overflow: T[] } {
  const cap = maxVisibleServicePills(tier)
  if (services.length <= cap) {
    return { visible: services.slice(), overflow: [] }
  }
  const activeIdx = activeId != null ? services.findIndex((s) => s.id === activeId) : -1
  if (activeIdx < cap) {
    return {
      visible: services.slice(0, cap),
      overflow: services.slice(cap),
    }
  }
  const activeItem = services[activeIdx]
  const rest = services.filter((_, idx) => idx !== activeIdx)
  const visible = [activeItem, ...rest.slice(0, Math.max(0, cap - 1))]
  const visibleIds = new Set(visible.map((s) => s.id))
  const overflow = services.filter((s) => !visibleIds.has(s.id))
  return { visible, overflow }
}

export const useLayoutStore = defineStore('layout', () => {
  const activeNav = ref<NavSection>('apis')
  const shellWidth = ref<number>(1360)
  const shellHeight = ref<number>(860)
  const mainWidth = ref<number>(1040)

  const sidebarCollapsed = ref<boolean>(false)
  const sidebarWidth = ref<number>(260)
  const drawerOpen = ref<boolean>(false)
  const drawerHeight = ref<number>(220)

  const tier = computed<ContainerTier>(() => computeContainerTier(shellWidth.value))
  const isStackedEditor = computed<boolean>(() => mainWidth.value < 820)
  const navRailWidth = computed<number>(() => {
    if (tier.value === 'compact') return 48
    if (tier.value === 'standard') return 52
    return 56
  })

  function setShellWidth(w: number, h?: number): void {
    shellWidth.value = w
    if (typeof h === 'number' && h > 0) shellHeight.value = h
    sidebarWidth.value = clampSidebarWidth(sidebarWidth.value, tier.value)
    drawerHeight.value = clampDrawerHeight(drawerHeight.value, shellHeight.value)
  }

  function setMainWidth(w: number): void {
    mainWidth.value = w
  }

  function setSidebarWidth(w: number): void {
    sidebarWidth.value = clampSidebarWidth(w, tier.value)
  }

  function setDrawerHeight(h: number): void {
    drawerHeight.value = clampDrawerHeight(h, shellHeight.value)
  }

  function toggleSidebar(): void {
    sidebarCollapsed.value = !sidebarCollapsed.value
  }

  function toggleDrawer(): void {
    drawerOpen.value = !drawerOpen.value
  }

  function setActiveNav(next: NavSection): void {
    activeNav.value = next
  }

  return {
    activeNav,
    shellWidth,
    shellHeight,
    mainWidth,
    sidebarCollapsed,
    sidebarWidth,
    drawerOpen,
    drawerHeight,
    tier,
    isStackedEditor,
    navRailWidth,
    setShellWidth,
    setMainWidth,
    setSidebarWidth,
    setDrawerHeight,
    toggleSidebar,
    toggleDrawer,
    setActiveNav,
  }
})
