import { t } from '../Locale/translate'

const sectionKeys = {
  terms: ['demo', 'accounts', 'payments', 'submissions', 'changes'],
  privacy: ['data', 'location', 'use', 'sharing', 'retention', 'choices', 'changes'],
} as const

export function localizedPolicySections(policy: keyof typeof sectionKeys) {
  return sectionKeys[policy].map(section => ({
    title: t(`legal.${policy}.${section}.title`),
    body: t(`legal.${policy}.${section}.body`),
  }))
}
