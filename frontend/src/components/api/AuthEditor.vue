<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertTriangle, KeyRound, ShieldCheck } from 'lucide-vue-next'
import { hostClient } from '../../services/hostClient.ts'
import type { ApiKeyLocation, RequestAuthKind, RequestAuthSpec } from '../../types/host.ts'
import { detectSuspectedPlaintextSecret } from '../../utils/httpDebugHelpers.ts'
import type { SmSelectOption } from '../../utils/selectMenu.ts'
import SmSelect from '../common/SmSelect.vue'
import VarInput from '../common/VarInput.vue'

const props = defineProps<{
  modelValue: RequestAuthSpec
  envSlug: string | null
  interfaceVars?: string[]
}>()

const emit = defineEmits<{
  (event: 'update:modelValue', next: RequestAuthSpec): void
}>()

const { t } = useI18n()
const notice = ref('')

const authKindOptions = computed<SmSelectOption[]>(() => [
  { value: 'none', label: t('api.authNone') },
  { value: 'bearer', label: t('api.authBearer') },
  { value: 'basic', label: t('api.authBasic') },
  { value: 'api_key', label: t('api.authApiKey') },
])

const apiKeyInOptions = computed<SmSelectOption[]>(() => [
  { value: 'header', label: t('api.authInHeader') },
  { value: 'query', label: t('api.authInQuery') },
])

const suspectedSecretField = computed<'token' | 'password' | 'api_key_value' | null>(() => {
  const auth = props.modelValue
  if (auth.kind === 'bearer' && detectSuspectedPlaintextSecret(auth.token)) {
    return 'token'
  }
  if (auth.kind === 'basic' && detectSuspectedPlaintextSecret(auth.password)) {
    return 'password'
  }
  if (auth.kind === 'api_key' && detectSuspectedPlaintextSecret(auth.api_key_value)) {
    return 'api_key_value'
  }
  return null
})

function updateAuth(patch: Partial<RequestAuthSpec>): void {
  emit('update:modelValue', { ...props.modelValue, ...patch })
}

async function handleStoreSecretInKeyring(): Promise<void> {
  const field = suspectedSecretField.value
  if (!field) return
  const rawValue = props.modelValue[field].trim()
  if (!rawValue) return

  const keyName =
    field === 'token'
      ? 'AUTH_BEARER_TOKEN'
      : field === 'password'
        ? 'AUTH_BASIC_PASSWORD'
        : 'AUTH_API_KEY'
  const scope = props.envSlug?.trim() ? `env/${props.envSlug.trim()}` : 'debug-auth'
  try {
    await hostClient.secretSet(scope, keyName, rawValue)
    updateAuth({ [field]: `\${vars.${keyName}}` } as Partial<RequestAuthSpec>)
    notice.value = t('api.authStoredInKeyring')
    setTimeout(() => {
      notice.value = ''
    }, 3000)
  } catch {
    // Non-fatal in preview environments without OS keyring.
  }
}
</script>

<template>
  <div class="auth-editor">
    <div class="auth-row">
      <label class="auth-label" for="sm-auth-kind">{{ t('api.authTypeLabel') }}</label>
      <SmSelect
        id="sm-auth-kind"
        class="auth-select"
        :model-value="modelValue.kind"
        :options="authKindOptions"
        @change="updateAuth({ kind: $event as RequestAuthKind })"
      />
    </div>

    <div v-if="modelValue.kind === 'none'" class="auth-none-hint">
      <ShieldCheck :size="15" />
      <span>{{ t('api.authNoneHint') }}</span>
    </div>

    <template v-else-if="modelValue.kind === 'bearer'">
      <div class="auth-row">
        <label class="auth-label" for="sm-auth-token">{{ t('api.authToken') }}</label>
        <VarInput
          id="sm-auth-token"
          input-class="sm-input sm-mono auth-input"
          :model-value="modelValue.token"
          placeholder="${vars.API_TOKEN}"
          :interface-vars="interfaceVars"
          scene="outbound_request"
          @update:model-value="updateAuth({ token: $event })"
        />
      </div>
    </template>

    <template v-else-if="modelValue.kind === 'basic'">
      <div class="auth-row">
        <label class="auth-label" for="sm-auth-user">{{ t('api.authUsername') }}</label>
        <VarInput
          id="sm-auth-user"
          input-class="sm-input sm-mono auth-input"
          :model-value="modelValue.username"
          placeholder="admin"
          :interface-vars="interfaceVars"
          scene="outbound_request"
          @update:model-value="updateAuth({ username: $event })"
        />
      </div>
      <div class="auth-row">
        <label class="auth-label" for="sm-auth-pass">{{ t('api.authPassword') }}</label>
        <VarInput
          id="sm-auth-pass"
          type="password"
          input-class="sm-input sm-mono auth-input"
          :model-value="modelValue.password"
          placeholder="${vars.BASIC_PASSWORD}"
          :interface-vars="interfaceVars"
          scene="outbound_request"
          @update:model-value="updateAuth({ password: $event })"
        />
      </div>
    </template>

    <template v-else-if="modelValue.kind === 'api_key'">
      <div class="auth-row">
        <label class="auth-label" for="sm-auth-key-name">{{ t('api.authApiKeyName') }}</label>
        <VarInput
          id="sm-auth-key-name"
          input-class="sm-input sm-mono auth-input"
          :model-value="modelValue.api_key_name"
          placeholder="X-API-Key"
          :interface-vars="interfaceVars"
          scene="outbound_request"
          @update:model-value="updateAuth({ api_key_name: $event })"
        />
      </div>
      <div class="auth-row">
        <label class="auth-label" for="sm-auth-key-val">{{ t('api.authApiKeyValue') }}</label>
        <VarInput
          id="sm-auth-key-val"
          input-class="sm-input sm-mono auth-input"
          :model-value="modelValue.api_key_value"
          placeholder="${vars.API_KEY}"
          :interface-vars="interfaceVars"
          scene="outbound_request"
          @update:model-value="updateAuth({ api_key_value: $event })"
        />
      </div>
      <div class="auth-row">
        <label class="auth-label" for="sm-auth-key-in">{{ t('api.authApiKeyIn') }}</label>
        <SmSelect
          id="sm-auth-key-in"
          class="auth-select"
          :model-value="modelValue.api_key_in"
          :options="apiKeyInOptions"
          @change="updateAuth({ api_key_in: $event as ApiKeyLocation })"
        />
      </div>
    </template>

    <div v-if="suspectedSecretField" class="sm-alert sm-alert--warning auth-warn">
      <AlertTriangle :size="14" class="warn-icon" />
      <div class="warn-body">
        <span>{{ t('api.authPlaintextWarning') }}</span>
        <button
          type="button"
          class="sm-btn sm-btn--sm"
          @click="handleStoreSecretInKeyring"
        >
          <KeyRound :size="12" />
          <span>{{ t('api.authStoreInKeyring') }}</span>
        </button>
      </div>
    </div>

    <div v-if="notice" class="sm-alert sm-alert--success">
      <ShieldCheck :size="14" />
      <span>{{ notice }}</span>
    </div>
  </div>
</template>

<style scoped>
.auth-editor {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 620px;
}

.auth-row {
  display: grid;
  grid-template-columns: 120px minmax(0, 1fr);
  align-items: center;
  gap: 10px;
}

.auth-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--sm-wb-text-secondary);
}

.auth-select {
  max-width: 240px;
  height: 30px;
}

.auth-input {
  width: 100%;
  height: 30px;
}

.auth-none-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px;
  border: 1px dashed var(--sm-wb-border);
  border-radius: var(--sm-wb-radius-md);
  color: var(--sm-wb-text-muted);
  font-size: 12px;
}

.auth-warn {
  align-items: center;
}

.warn-icon {
  flex-shrink: 0;
}

.warn-body {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
</style>
