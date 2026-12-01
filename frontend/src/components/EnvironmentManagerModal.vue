<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus'
import { KeyRound, Plus, Trash2 } from 'lucide-vue-next'
import { useWorkspacesStore } from '../stores/workspaces.ts'
import { useThemeStore } from '../stores/theme.ts'
import { persistEnvironmentWithSecrets, maskSecretValue } from '../utils/envSecrets.ts'
import type { ProjectEnvironmentItem } from '../services/sidecarClient.ts'

const props = defineProps<{
  visible: boolean
}>()

const emit = defineEmits<{
  (e: 'update:visible', val: boolean): void
}>()

const { t } = useI18n()
const wsStore = useWorkspacesStore()
const theme = useThemeStore()

const envList = ref<ProjectEnvironmentItem[]>([])
const activeEnvIdx = ref(0)
const secretDrafts = ref<Record<string, Record<string, string>>>({})
const removedSecrets = ref<Record<string, string[]>>({})
const newVarKey = ref('')
const newVarVal = ref('')
const newSecretKey = ref('')
const newSecretVal = ref('')
const fallbackWarning = ref(false)
const saving = ref(false)

watch(
  () => props.visible,
  (open) => {
    if (!open) return
    const existing = wsStore.activeWorkspace?.project.environments ?? []
    envList.value = JSON.parse(JSON.stringify(existing))
    activeEnvIdx.value = 0
    secretDrafts.value = {}
    removedSecrets.value = {}
    fallbackWarning.value = theme.keyringFallbackActive
  },
)

function addEnvironment(): void {
  const idx = envList.value.length + 1
  envList.value.push({
    id: `env-${Date.now()}-${idx}`,
    name: `Env ${idx}`,
    base_url: '',
    variables: {},
    secret_keys: [],
  })
  activeEnvIdx.value = envList.value.length - 1
}

function addVariable(): void {
  const env = envList.value[activeEnvIdx.value]
  if (!env || !newVarKey.value.trim()) return
  env.variables = env.variables ?? {}
  env.variables[newVarKey.value.trim()] = newVarVal.value
  newVarKey.value = ''
  newVarVal.value = ''
}

function addSecret(): void {
  const env = envList.value[activeEnvIdx.value]
  const k = newSecretKey.value.trim()
  if (!env || !k) return
  env.secret_keys = env.secret_keys ?? []
  if (!env.secret_keys.includes(k)) {
    env.secret_keys.push(k)
  }
  secretDrafts.value[env.id] = secretDrafts.value[env.id] ?? {}
  secretDrafts.value[env.id][k] = newSecretVal.value
  newSecretKey.value = ''
  newSecretVal.value = ''
}

function removeSecret(key: string): void {
  const env = envList.value[activeEnvIdx.value]
  if (!env) return
  env.secret_keys = (env.secret_keys ?? []).filter((k) => k !== key)
  removedSecrets.value[env.id] = removedSecrets.value[env.id] ?? []
  removedSecrets.value[env.id].push(key)
  if (secretDrafts.value[env.id]) {
    delete secretDrafts.value[env.id][key]
  }
}

async function onSaveAll(): Promise<void> {
  const ws = wsStore.activeWorkspace
  if (!ws) return
  saving.value = true
  try {
    const sanitized: ProjectEnvironmentItem[] = []
    let fallbackHit = false
    for (const env of envList.value) {
      const res = await persistEnvironmentWithSecrets({
        workspaceCode: ws.project.code,
        env,
        secretValues: secretDrafts.value[env.id] ?? {},
        removedSecretKeys: removedSecrets.value[env.id] ?? [],
      })
      if (res.keyringFallbackUsed) fallbackHit = true
      sanitized.push(res.sanitizedEnv)
    }
    fallbackWarning.value = fallbackHit || theme.keyringFallbackActive
    await wsStore.updateProjectConfig({ environments: sanitized })
    ElMessage.success(t('editor.saved'))
    emit('update:visible', false)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <el-dialog
    :model-value="props.visible"
    :title="t('env.title')"
    width="680px"
    @close="emit('update:visible', false)"
  >
    <div v-if="fallbackWarning" class="warn-box">
      {{ t('env.keyringFallbackWarn') }}
    </div>

    <div class="env-layout">
      <div class="env-sidebar">
        <el-button size="small" @click="addEnvironment">
          <Plus :size="13" :stroke-width="1.75" aria-hidden="true" />
          <span style="margin-left: 4px">{{ t('env.addEnv') }}</span>
        </el-button>
        <button
          v-for="(env, idx) in envList"
          :key="env.id"
          type="button"
          class="env-pill"
          :class="{ 'is-active': idx === activeEnvIdx }"
          @click="activeEnvIdx = idx"
        >
          <span class="sm-truncate">{{ env.name }}</span>
        </button>
      </div>

      <div v-if="envList[activeEnvIdx]" class="env-detail">
        <div class="field-row">
          <span>{{ t('env.envName') }}</span>
          <el-input v-model="envList[activeEnvIdx].name" size="small" />
        </div>
        <div class="field-row">
          <span>{{ t('env.baseUrl') }}</span>
          <el-input v-model="envList[activeEnvIdx].base_url" size="small" class="sm-mono-num" />
        </div>

        <div class="sub-title">{{ t('env.variables') }}</div>
        <div
          v-for="(val, k) in envList[activeEnvIdx].variables"
          :key="String(k)"
          class="kv-row"
        >
          <span class="kv-key sm-mono-num">{{ k }}</span>
          <span class="kv-val sm-mono-num">{{ val }}</span>
        </div>
        <div class="add-row">
          <el-input v-model="newVarKey" size="small" placeholder="KEY" />
          <el-input v-model="newVarVal" size="small" placeholder="value" />
          <el-button size="small" @click="addVariable">{{ t('env.addVar') }}</el-button>
        </div>

        <div class="sub-title">
          <KeyRound :size="13" :stroke-width="1.75" aria-hidden="true" />
          <span>{{ t('env.secrets') }}</span>
        </div>
        <div
          v-for="sKey in envList[activeEnvIdx].secret_keys"
          :key="sKey"
          class="kv-row"
        >
          <span class="kv-key sm-mono-num">{{ sKey }}</span>
          <span class="kv-val sm-mono-num">{{ maskSecretValue(secretDrafts[envList[activeEnvIdx].id]?.[sKey] || 'stored') }}</span>
          <button type="button" class="del-btn" :aria-label="t('env.delete')" @click="removeSecret(sKey)">
            <Trash2 :size="13" :stroke-width="1.75" aria-hidden="true" />
          </button>
        </div>
        <div class="add-row">
          <el-input v-model="newSecretKey" size="small" placeholder="SECRET_KEY" />
          <el-input
            v-model="newSecretVal"
            type="password"
            show-password
            size="small"
            :placeholder="t('env.secretPlaceholder')"
          />
          <el-button size="small" @click="addSecret">{{ t('env.addSecret') }}</el-button>
        </div>
      </div>
    </div>

    <template #footer>
      <el-button @click="emit('update:visible', false)">{{ t('modals.cancel') }}</el-button>
      <el-button type="primary" :loading="saving" @click="onSaveAll">
        {{ t('env.saveEnv') }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.warn-box {
  padding: var(--sm-space-2);
  margin-bottom: var(--sm-space-3);
  border-radius: var(--sm-radius-md);
  background-color: var(--sm-warning-soft);
  color: var(--sm-warning);
  font-size: 12px;
}

.env-layout {
  display: grid;
  grid-template-columns: 160px minmax(0, 1fr);
  gap: var(--sm-space-3);
}

.env-sidebar {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-2);
}

.env-pill {
  padding: 6px 8px;
  border-radius: var(--sm-radius-md);
  border: 1px solid var(--sm-border);
  background-color: var(--sm-bg-surface);
  text-align: left;
}

.env-pill.is-active {
  border-color: var(--sm-primary);
  background-color: var(--sm-primary-soft);
  color: var(--sm-primary);
}

.env-detail {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-2);
}

.field-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
}

.sub-title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: var(--sm-space-2);
  font-size: 12px;
  font-weight: 600;
  color: var(--sm-text-secondary);
}

.kv-row {
  display: flex;
  align-items: center;
  gap: var(--sm-space-2);
  padding: 4px 8px;
  border-radius: var(--sm-radius-sm);
  background-color: var(--sm-bg-subtle);
  font-size: 12px;
}

.kv-key {
  min-width: 120px;
  font-weight: 600;
}

.kv-val {
  flex: 1;
  color: var(--sm-text-secondary);
}

.del-btn {
  border: none;
  background: transparent;
  color: var(--sm-danger);
}

.add-row {
  display: grid;
  grid-template-columns: 1fr 1fr auto;
  gap: var(--sm-space-2);
}
</style>
