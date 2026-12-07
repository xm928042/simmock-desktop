<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  ArrowLeft,
  Gauge,
  GitBranch,
} from 'lucide-vue-next'
import { useWorkbenchStore } from '../../stores/workbench.ts'
import { useWorkspaceStore } from '../../stores/workspace.ts'

const { t } = useI18n()
const workbench = useWorkbenchStore()
const workspace = useWorkspaceStore()

const project = computed(() => workspace.draftProject)
const scenarios = computed(() => project.value?.scenarios ?? [])
const loadPlans = computed(() => project.value?.load_plans ?? [])

function goBackToCollections(): void {
  workbench.setActiveModule('collections')
}
</script>

<template>
  <section class="placeholder-pane sm-scroll">
    <div class="placeholder-inner">
      <!-- Scenarios Overview -->
      <template v-if="workbench.activeModule === 'scenarios'">
        <div class="module-hero">
          <div class="module-icon-wrap">
            <GitBranch :size="22" />
          </div>
          <div class="module-hero-text">
            <h2 class="module-title">{{ t('placeholder.scenariosTitle') }}</h2>
            <p class="module-desc">
              {{ t('placeholder.scenariosDesc', { n: scenarios.length }) }}
            </p>
          </div>
          <button type="button" class="sm-btn" @click="goBackToCollections">
            <ArrowLeft :size="14" />
            <span>{{ t('placeholder.backToCollections') }}</span>
          </button>
        </div>

        <div v-if="scenarios.length === 0" class="sm-empty-state module-empty">
          <span>{{ t('workbench.moduleEmptyList') }}</span>
        </div>

        <div v-else class="summary-grid">
          <article v-for="sc in scenarios" :key="sc.id" class="summary-card">
            <div class="card-header">
              <span class="card-title">{{ sc.name || sc.id }}</span>
              <span class="card-code sm-mono">{{ sc.id }}</span>
            </div>
            <p v-if="sc.description" class="card-desc">{{ sc.description }}</p>
            <div class="card-metrics">
              <span class="metric-chip sm-mono">
                {{ t('workbench.scenarioSetup') }}: {{ sc.setup_steps.length }}
              </span>
              <span class="metric-chip sm-mono">
                {{ t('workbench.scenarioMain') }}: {{ sc.main_steps.length }}
              </span>
              <span class="metric-chip sm-mono">
                {{ t('workbench.scenarioTeardown') }}: {{ sc.teardown_steps.length }}
              </span>
            </div>
          </article>
        </div>
      </template>

      <!-- Load Runner Overview -->
      <template v-else-if="workbench.activeModule === 'load'">
        <div class="module-hero">
          <div class="module-icon-wrap">
            <Gauge :size="22" />
          </div>
          <div class="module-hero-text">
            <h2 class="module-title">{{ t('placeholder.loadTitle') }}</h2>
            <p class="module-desc">
              {{ t('placeholder.loadDesc', { n: loadPlans.length }) }}
            </p>
          </div>
          <button type="button" class="sm-btn" @click="goBackToCollections">
            <ArrowLeft :size="14" />
            <span>{{ t('placeholder.backToCollections') }}</span>
          </button>
        </div>

        <div v-if="loadPlans.length === 0" class="sm-empty-state module-empty">
          <span>{{ t('workbench.moduleEmptyList') }}</span>
        </div>

        <div v-else class="summary-grid">
          <article v-for="plan in loadPlans" :key="plan.id" class="summary-card">
            <div class="card-header">
              <span class="card-title">{{ plan.name || plan.id }}</span>
              <span class="card-code sm-mono">{{ plan.profile.mode }}</span>
            </div>
            <div class="card-sub sm-mono">
              {{ plan.scenario_id }} · {{ plan.target_env_slug }}
            </div>
            <div class="card-metrics">
              <span class="metric-chip sm-mono">
                {{ t('workbench.loadVus') }}: {{ plan.profile.max_vus }}
              </span>
              <span v-if="plan.profile.target_rps != null" class="metric-chip sm-mono">
                {{ t('workbench.loadRps') }}: {{ plan.profile.target_rps }}
              </span>
              <span v-if="plan.profile.duration_sec != null" class="metric-chip sm-mono">
                {{ t('workbench.loadDuration') }}: {{ plan.profile.duration_sec }}s
              </span>
              <span class="metric-chip sm-mono">
                {{ t('workbench.loadSlaRules') }}: {{ plan.sla_rules.length }}
              </span>
            </div>
          </article>
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
.placeholder-pane {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 24px 28px;
  background: var(--sm-wb-bg);
}

.placeholder-inner {
  max-width: 960px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.module-hero {
  display: flex;
  align-items: flex-start;
  gap: 14px;
  padding: 18px 20px;
  border-radius: var(--sm-wb-radius-lg);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
}

.module-icon-wrap {
  width: 42px;
  height: 42px;
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-accent-soft);
  color: var(--sm-wb-accent);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.module-hero-text {
  flex: 1 1 auto;
  min-width: 0;
}

.module-title {
  margin: 0 0 6px;
  font-size: 16px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.module-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--sm-wb-text-secondary);
}

.module-empty {
  border: 1px dashed var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  background: var(--sm-wb-panel);
}

.summary-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
}

.summary-card {
  padding: 14px;
  border-radius: var(--sm-wb-radius-md);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-panel);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.card-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--sm-wb-text);
}

.card-code {
  font-size: 11px;
  color: var(--sm-wb-text-muted);
}

.card-desc,
.card-sub {
  margin: 0;
  font-size: 12px;
  color: var(--sm-wb-text-secondary);
}

.card-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.metric-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 20px;
  padding: 0 7px;
  border-radius: var(--sm-wb-radius-xs);
  border: 1px solid var(--sm-wb-border);
  background: var(--sm-wb-bg);
  color: var(--sm-wb-text-secondary);
  font-size: 11px;
}

.truncate {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
