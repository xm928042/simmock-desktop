<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessage } from 'element-plus'
import { FolderOpen } from 'lucide-vue-next'
import { sidecarClient } from '../services/sidecarClient.ts'
import { openLogsDir, setCloseBehavior } from '../services/desktopBridge.ts'
import { useThemeStore, type ThemeMode } from '../stores/theme.ts'
import { setLocale, type SupportedLocale } from '../i18n/index.ts'

const { t, locale } = useI18n()
const theme = useThemeStore()

const langValue = ref<SupportedLocale>(locale.value === 'zh-CN' ? 'zh-CN' : 'en-US')
const themeValue = ref<ThemeMode>(theme.mode)
const denylistText = ref('')
const logRetentionDays = ref(7)
const logMaxRows = ref(5000)
const minimizeToTray = ref(true)
const saving = ref(false)

async function loadSettings(): Promise<void> {
  try {
    const s = await sidecarClient.getSettings()
    denylistText.value = (s.outbound_denylist ?? []).join('\n')
    logRetentionDays.value = s.log_retention_days ?? 7
    logMaxRows.value = s.log_max_rows ?? 5000
    if (s.language === 'zh-CN' || s.language === 'en-US') {
      langValue.value = s.language
    }
  } catch {
    // Keep defaults if offline
  }
}

async function onSave(): Promise<void> {
  saving.value = true
  try {
    setLocale(langValue.value)
    theme.setMode(themeValue.value)
    await setCloseBehavior(minimizeToTray.value)
    const denylist = denylistText.value
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    await sidecarClient.updateSettings({
      language: langValue.value,
      outbound_denylist: denylist,
      log_retention_days: logRetentionDays.value,
      log_max_rows: logMaxRows.value,
    })
    ElMessage.success(t('settings.savedSuccess'))
  } finally {
    saving.value = false
  }
}

onMounted(() => {
  void loadSettings()
})
</script>

<template>
  <div class="settings-scroll sm-scroll" data-testid="settings-view">
    <div class="settings-container">
      <h2 class="settings-title">{{ t('settings.title') }}</h2>

      <div class="setting-row">
        <span>{{ t('settings.language') }}</span>
        <el-select v-model="langValue" size="small" style="width: 180px">
          <el-option label="简体中文 (zh-CN)" value="zh-CN" />
          <el-option label="English (en-US)" value="en-US" />
        </el-select>
      </div>

      <div class="setting-row">
        <span>{{ t('settings.theme') }}</span>
        <el-select v-model="themeValue" size="small" style="width: 180px">
          <el-option label="System" value="system" />
          <el-option label="Light" value="light" />
          <el-option label="Dark" value="dark" />
        </el-select>
      </div>

      <div class="setting-row">
        <span>{{ t('settings.closeBehavior') }}</span>
        <el-switch v-model="minimizeToTray" />
      </div>

      <div class="setting-row">
        <span>{{ t('settings.logRetentionDays') }}</span>
        <el-input-number v-model="logRetentionDays" :min="1" :max="365" size="small" />
      </div>

      <div class="setting-row">
        <span>{{ t('settings.logMaxRows') }}</span>
        <el-input-number v-model="logMaxRows" :min="100" :max="100000" :step="500" size="small" />
      </div>

      <div class="setting-block">
        <span>{{ t('settings.outboundDenylist') }}</span>
        <el-input v-model="denylistText" type="textarea" :rows="4" class="sm-mono-num" />
      </div>

      <div class="setting-actions">
        <el-button size="small" @click="openLogsDir()">
          <FolderOpen :size="14" :stroke-width="1.75" aria-hidden="true" />
          <span style="margin-left: 4px">{{ t('settings.openLogsDir') }}</span>
        </el-button>
        <el-button type="primary" size="small" :loading="saving" @click="onSave">
          {{ t('settings.saveSettings') }}
        </el-button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.settings-scroll {
  flex: 1;
  min-width: 0;
  min-height: 0;
  padding: var(--sm-space-5);
}

.settings-container {
  max-width: 960px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-4);
}

.settings-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
}

.setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--sm-space-3);
  padding-bottom: var(--sm-space-2);
  border-bottom: 1px solid var(--sm-border-subtle);
}

.setting-block {
  display: flex;
  flex-direction: column;
  gap: var(--sm-space-2);
}

.setting-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--sm-space-2);
}
</style>
