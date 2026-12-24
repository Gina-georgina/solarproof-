export const locales = ['en', 'es', 'fr', 'de', 'ar', 'pt-BR'] as const
export type Locale = (typeof locales)[number]
export const defaultLocale: Locale = 'en'

export const SUPPORTED_LOCALES = locales

export const LOCALE_LABELS: Record<Locale, string> = {
  en: 'EN',
  es: 'ES',
  fr: 'FR',
  de: 'DE',
  ar: 'AR (preview)',
  'pt-BR': 'PT-BR',
}
export const LOCALE_NAMES: Record<Locale, string> = {
  en: 'English',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
  ar: 'Arabic (RTL preview)',
  'pt-BR': 'Português (BR)',
}

export const LOCALE_DIRECTIONS: Record<Locale, 'ltr' | 'rtl'> = {
  en: 'ltr',
  es: 'ltr',
  fr: 'ltr',
  de: 'ltr',
  ar: 'rtl',
  'pt-BR': 'ltr',
}

export const LOCALE_FORMATS: Record<Locale, string> = {
  en: 'en-US',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
  ar: 'ar',
  'pt-BR': 'pt-BR',
}

export function getFormatLocale(locale: Locale): string {
  return LOCALE_FORMATS[locale] ?? LOCALE_FORMATS[defaultLocale]
}

export function formatDate(
  date: Date | number,
  locale: Locale,
  options?: Intl.DateTimeFormatOptions,
): string {
  return new Intl.DateTimeFormat(getFormatLocale(locale), options).format(date)
}

export function formatNumber(
  value: number,
  locale: Locale,
  options?: Intl.NumberFormatOptions,
): string {
  return new Intl.NumberFormat(getFormatLocale(locale), options).format(value)
}

export const EMAIL_LOCALES = ['en', 'fr'] as const
export type EmailLocale = (typeof EMAIL_LOCALES)[number]
export const defaultEmailLocale: EmailLocale = 'en'

function isEmailLocale(value: string): value is EmailLocale {
  return (EMAIL_LOCALES as readonly string[]).includes(value)
}

/**
 * Maps a cooperative's `preferred_locale` setting to a supported email locale.
 * Accepts any value from SUPPORTED_LOCALES (or a regional variant such as
 * `fr-CA`), falling back to the default email locale when unsupported.
 */
export function resolveEmailLocale(
  preferredLocale: string | null | undefined,
): EmailLocale {
  if (!preferredLocale) return defaultEmailLocale

  const normalized = preferredLocale.trim()
  if (!normalized) return defaultEmailLocale

  if (isEmailLocale(normalized)) return normalized

  const base = normalized.split(/[-_]/)[0]?.toLowerCase() ?? ''
  if (isEmailLocale(base)) return base

  return defaultEmailLocale
}
</｜｜DSML｜｜ parameter>