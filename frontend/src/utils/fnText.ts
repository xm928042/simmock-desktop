import { i18n } from '../i18n/index.ts'

export interface FunctionMeta {
  name: string
  name_en?: string
  category: string
  signature: string
  signature_en?: string
  returns: string
  description: string
  description_en?: string
  example: string
  cn_only?: boolean
  default_args?: string | null
}

export function localizedText(zh: string, en?: string): string {
  const loc = String(i18n.global.locale.value)
  return loc.startsWith('en') && en && en.trim() ? en : zh
}

export function fnDescriptionOf(f: Pick<FunctionMeta, 'description' | 'description_en'>): string {
  return localizedText(f.description, f.description_en)
}

export function fnNameOf(f: Pick<FunctionMeta, 'name' | 'name_en'>): string {
  return localizedText(f.name, f.name_en)
}

export function fnSignatureOf(f: Pick<FunctionMeta, 'signature' | 'signature_en'>): string {
  return localizedText(f.signature, f.signature_en)
}
