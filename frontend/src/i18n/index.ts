import { createI18n } from 'vue-i18n'
import zhCN from './zh-CN.ts'
import enUS from './en-US.ts'

export type SupportedLocale = 'zh-CN' | 'en-US'

export function detectDefaultLocale(): SupportedLocale {
  if (typeof localStorage !== 'undefined') {
    const saved = localStorage.getItem('simmock.locale')
    if (saved === 'zh-CN' || saved === 'en-US') return saved
  }
  if (typeof navigator !== 'undefined' && navigator.language.toLowerCase().startsWith('zh')) {
    return 'zh-CN'
  }
  return 'en-US'
}

export const i18n = createI18n({
  legacy: false,
  locale: detectDefaultLocale(),
  fallbackLocale: 'en-US',
  messages: {
    'zh-CN': zhCN,
    'en-US': enUS,
  },
})

export function setLocale(locale: SupportedLocale): void {
  i18n.global.locale.value = locale
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem('simmock.locale', locale)
  }
}
