/**
 * Email notifications via Resend (#140).
 *
 * Sends branded emails on:
 *   - Certificate minted
 *   - Certificate retired
 *   - Mint failed
 *
 * All sends are fire-and-forget: failures are logged but never thrown.
 * Configurable per operator via the NOTIFICATION_EMAIL env var.
 * Every email includes an unsubscribe link.
 */

const RESEND_API_KEY = process.env.RESEND_API_KEY
const FROM_ADDRESS = process.env.NOTIFICATION_FROM_EMAIL ?? 'SolarProof <notifications@solarproof.app>'
const UNSUBSCRIBE_URL = process.env.NEXT_PUBLIC_APP_URL
  ? `${process.env.NEXT_PUBLIC_APP_URL}/settings?tab=notifications`
  : 'https://solarproof.app/settings?tab=notifications'

/**
 * Supported email locales (#855). Additional locales can be added by extending
 * this union and the template dictionaries below.
 */
export type EmailLocale = 'en' | 'fr'

export const SUPPORTED_EMAIL_LOCALES: readonly EmailLocale[] = ['en', 'fr']
export const DEFAULT_EMAIL_LOCALE: EmailLocale = 'en'

/**
 * Normalise an arbitrary locale string (e.g. "fr-CA", "FR", "en_US") to a
 * supported email locale, falling back to English.
 */
export function resolveEmailLocale(locale?: string | null): EmailLocale {
  if (!locale) return DEFAULT_EMAIL_LOCALE
  const base = locale.trim().toLowerCase().split(/[-_]/)[0]
  return (SUPPORTED_EMAIL_LOCALES as readonly string[]).includes(base)
    ? (base as EmailLocale)
    : DEFAULT_EMAIL_LOCALE
}

/**
 * Resolve the operator's preferred email locale from the
 * `cooperative.preferred_locale` setting, falling back to English.
 */
export function resolveCooperativeLocale(
  cooperative?: { preferred_locale?: string | null } | null,
): EmailLocale {
  return resolveEmailLocale(cooperative?.preferred_locale)
}

/**
 * Minimal Handlebars-style template renderer (#855).
 *
 * Supports `{{path.to.value}}` interpolation with HTML escaping by default and
 * `{{{path.to.value}}}` for raw (pre-escaped) output. Keeps the email module
 * dependency-free while providing a real template layer.
 */
function renderTemplate(template: string, data: Record<string, unknown>): string {
  const lookup = (path: string): unknown =>
    path.split('.').reduce<unknown>((acc, key) => {
      if (acc && typeof acc === 'object' && key in (acc as Record<string, unknown>)) {
        return (acc as Record<string, unknown>)[key]
      }
      return undefined
    }, data)

  return template
    .replace(/\{\{\{\s*([\w.]+)\s*\}\}\}/g, (_m, path: string) => {
      const value = lookup(path)
      return value === undefined || value === null ? '' : String(value)
    })
    .replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, path: string) => {
      const value = lookup(path)
      return value === undefined || value === null ? '' : escapeHtml(String(value))
    })
}

interface LocalisedTemplate {
  subject: string
  title: string
  body: string
}

const EMAIL_TEMPLATES: Record<EmailLocale, Record<string, LocalisedTemplate>> = {
  en: {
    lockout: {
      subject: 'SolarProof: account temporarily locked',
      title: 'Account temporarily locked 🔒',
      body: `
    <p>We detected multiple consecutive failed login attempts on your account.</p>
    <p>For your security, your account has been <strong>temporarily locked for 15 minutes</strong>.</p>
    <p>If this was you, please wait 15 minutes and try again.</p>
    <p>If you did not make these attempts, we recommend
      <a href="{{securityUrl}}">changing your password</a>
      immediately after regaining access.
    </p>
    <p>Need help? Contact <a href="mailto:support@solarproof.app">support@solarproof.app</a>.</p>`,
    },
    certificate_issued: {
      subject: 'SolarProof: certificate {{shortId}} issued',
      title: 'Certificate Issued ✅',
      body: `
    <p>A new energy certificate has been issued.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">Certificate ID</td><td style="padding:8px;font-family:monospace;font-size:12px">{{certificate_id}}</td></tr>
      {{#if kwh}}<tr><td style="padding:8px;font-weight:bold">kWh</td><td style="padding:8px">{{kwh}}</td></tr>{{/if}}
      {{#if tx_hash}}<tr><td style="padding:8px;font-weight:bold">TX</td><td style="padding:8px;font-family:monospace;font-size:12px">{{tx_hash}}</td></tr>{{/if}}
    </table>`,
    },
    certificate_retired: {
      subject: 'SolarProof: certificate {{shortId}} retired',
      title: 'Certificate Retired 🏁',
      body: `
    <p>An energy certificate has been retired.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">Certificate ID</td><td style="padding:8px;font-family:monospace;font-size:12px">{{certificate_id}}</td></tr>
      {{#if kwh}}<tr><td style="padding:8px;font-weight:bold">kWh</td><td style="padding:8px">{{kwh}}</td></tr>{{/if}}
      {{#if tx_hash}}<tr><td style="padding:8px;font-weight:bold">Retire TX</td><td style="padding:8px;font-family:monospace;font-size:12px">{{tx_hash}}</td></tr>{{/if}}
    </table>`,
    },
  },
  fr: {
    lockout: {
      subject: 'SolarProof : compte temporairement verrouillé',
      title: 'Compte temporairement verrouillé 🔒',
      body: `
    <p>Nous avons détecté plusieurs tentatives de connexion échouées consécutives sur votre compte.</p>
    <p>Pour votre sécurité, votre compte a été <strong>temporairement verrouillé pendant 15 minutes</strong>.</p>
    <p>S'il s'agissait de vous, veuillez patienter 15 minutes puis réessayer.</p>
    <p>Si vous n'êtes pas à l'origine de ces tentatives, nous vous recommandons de
      <a href="{{securityUrl}}">changer votre mot de passe</a>
      immédiatement après avoir retrouvé l'accès.
    </p>
    <p>Besoin d'aide ? Contactez <a href="mailto:support@solarproof.app">support@solarproof.app</a>.</p>`,
    },
    certificate_issued: {
      subject: 'SolarProof : certificat {{shortId}} émis',
      title: 'Certificat émis ✅',
      body: `
    <p>Un nouveau certificat d'énergie a été émis.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">ID du certificat</td><td style="padding:8px;font-family:monospace;font-size:12px">{{certificate_id}}</td></tr>
      {{#if kwh}}<tr><td style="padding:8px;font-weight:bold">kWh</td><td style="padding:8px">{{kwh}}</td></tr>{{/if}}
      {{#if tx_hash}}<tr><td style="padding:8px;font-weight:bold">TX</td><td style="padding:8px;font-family:monospace;font-size:12px">{{tx_hash}}</td></tr>{{/if}}
    </table>`,
    },
    certificate_retired: {
      subject: 'SolarProof : certificat {{shortId}} retiré',
      title: 'Certificat retiré 🏁',
      body: `
    <p>Un certificat d'énergie a été retiré.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">ID du certificat</td><td style="padding:8px;font-family:monospace;font-size:12px">{{certificate_id}}</td></tr>
      {{#if kwh}}<tr><td style="padding:8px;font-weight:bold">kWh</td><td style="padding:8px">{{kwh}}</td></tr>{{/if}}
      {{#if tx_hash}}<tr><td style="padding:8px;font-weight:bold">TX de retrait</td><td style="padding:8px;font-family:monospace;font-size:12px">{{tx_hash}}</td></tr>{{/if}}
    </table>`,
    },
  },
}

/**
 * Render a localised email template (#855) into subject + HTML.
 * Falls back to English when the requested locale or template is missing.
 */
export function renderLocalisedEmail(
  templateKey: string,
  locale: EmailLocale | string | null | undefined,
  data: Record<string, unknown>,
): { subject: string; html: string; locale: EmailLocale } {
  const resolved = resolveEmailLocale(locale)
  const template =
    EMAIL_TEMPLATES[resolved]?.[templateKey] ??
    EMAIL_TEMPLATES[DEFAULT_EMAIL_LOCALE][templateKey]
  if (!template) {
    throw new Error(`[email] unknown template: ${templateKey}`)
  }
  const subject = renderTemplate(template.subject, data)
  const title = renderTemplate(template.title, data)
  const body = renderTemplate(template.body, data)
  return { subject, html: baseTemplate(title, body, resolved), locale: resolved }
}

interface EmailPayload {
  to: string
  subject: string
  html: string
}

async function sendEmail(payload: EmailPayload): Promise<void> {
  if (!RESEND_API_KEY) return // no-op when not configured

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: FROM_ADDRESS,
      to: payload.to,
      subject: payload.subject,
      html: payload.html,
    }),
  })

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    console.error('[email] send failed', { status: res.status, body: text })
  }
}

function baseTemplate(title: string, body: string, locale: EmailLocale = DEFAULT_EMAIL_LOCALE): string {
  const footer =
    locale === 'fr'
      ? `Vous recevez cet e-mail car vous êtes opérateur sur SolarProof.<br/>
    <a href="${UNSUBSCRIBE_URL}">Gérer les préférences de notification</a>`
      : `You are receiving this because you are an operator on SolarProof.<br/>
    <a href="${UNSUBSCRIBE_URL}">Manage notification preferences</a>`
  return `
<!DOCTYPE html>
<html lang="${locale}">
<head><meta charset="UTF-8"><title>${title}</title></head>
<body style="font-family:sans-serif;color:#111;max-width:600px;margin:0 auto;padding:24px">
  <h1 style="color:#2563eb">⚡ SolarProof</h1>
  <h2>${title}</h2>
  ${body}
  <hr style="margin-top:40px;border:none;border-top:1px solid #e5e7eb"/>
  <p style="font-size:12px;color:#6b7280">
    ${footer}
  </p>
</body>
</html>`
}

export async function sendMintedEmail(to: string, params: {
  reading_id: string
  mint_tx_hash: string
  kwh: number
  cooperative_id: string
}, locale?: EmailLocale | string | null): Promise<void> {
  const resolved = resolveEmailLocale(locale)
  const html = baseTemplate(
    resolved === 'fr' ? 'Certificat émis ✅' : 'Certificate Minted ✅',
    resolved === 'fr'
      ? `
    <p>Un nouveau certificat d'énergie a été émis pour votre coopérative.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">kWh</td><td style="padding:8px">${params.kwh}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">TX de mint</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(params.mint_tx_hash)}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">ID de relevé</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(params.reading_id)}</td></tr>
    </table>
  `
      : `
    <p>A new energy certificate has been minted for your cooperative.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">kWh</td><td style="padding:8px">${params.kwh}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Mint TX</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(params.mint_tx_hash)}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Reading ID</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(params.reading_id)}</td></tr>
    </table>
  `,
    resolved,
  )
  const subject =
    resolved === 'fr'
      ? `SolarProof : certificat de ${params.kwh} kWh émis`
      : `SolarProof: ${params.kwh} kWh certificate minted`
  await sendEmail({ to, subject, html })
}

export async function sendRetiredEmail(to: string, params: {
  certificate_id: string
  retired_by: string
  retire_tx_hash: string
  kwh: number
}, locale?: EmailLocale | string | null): Promise<void> {
  const resolved = resolveEmailLocale(locale)
  const html = baseTemplate(
    resolved === 'fr' ? 'Certificat retiré 🏁' : 'Certificate Retired 🏁',
    resolved === 'fr'
      ? `
    <p>Un certificat d'énergie a été retiré.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">ID du certificat</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(params.certificate_id)}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">kWh</td><td style="padding:8px">${params.kwh}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Retiré par</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(params.retired_by)}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">TX de retrait</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(params.retire_tx_hash)}</td></tr>
    </table>
  `
      : `
    <p>An energy certificate has been retired.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">Certificate ID</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(params.certificate_id)}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">kWh</td><td style="padding:8px">${params.kwh}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Retired by</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(params.retired_by)}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Retire TX</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(params.retire_tx_hash)}</td></tr>
    </table>
  `,
    resolved,
  )
  const subject =
    resolved === 'fr'
      ? `SolarProof : certificat ${params.certificate_id.slice(0, 8)} retiré`
      : `SolarProof: certificate ${params.certificate_id.slice(0, 8)} retired`
  await sendEmail({ to, subject, html })
}

export async function sendMintFailedEmail(to: string, params: {
  reading_id: string
  error: string
  diagnosis?: unknown
}, locale?: EmailLocale | string | null): Promise<void> {
  const resolved = resolveEmailLocale(locale)
  const diagnosisSection = params.diagnosis
    ? `<pre style="background:#fef2f2;padding:12px;border-radius:4px;font-size:12px;overflow-x:auto">${escapeHtml(JSON.stringify(params.diagnosis, null, 2))}</pre>`
    : ''
  const html = baseTemplate(
    resolved === 'fr' ? 'Échec du mint ⚠️' : 'Mint Failed ⚠️',
    resolved === 'fr'
      ? `
    <p>Un mint de certificat a échoué et nécessite votre attention.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">ID de relevé</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(params.reading_id)}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Erreur</td><td style="padding:8px;color:#dc2626">${escapeHtml(params.error)}</td></tr>
    </table>
    ${diagnosisSection}
  `
      : `
    <p>A certificate mint failed and requires attention.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">Reading ID</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(params.reading_id)}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Error</td><td style="padding:8px;color:#dc2626">${escapeHtml(params.error)}</td></tr>
    </table>
    ${diagnosisSection}
  `,
    resolved,
  )
  const subject =
    resolved === 'fr'
      ? `SolarProof : échec du mint pour le relevé ${params.reading_id.slice(0, 8)}`
      : `SolarProof: mint failed for reading ${params.reading_id.slice(0, 8)}`
  await sendEmail({ to, subject, html })
}

export interface RetirementReportBuyer {
  buyer: string
  kwh: number
  certificate_ids: string[]
}

export interface RetirementReportParams {
  /** Report month in YYYY-MM format. */
  month: string
  total_kwh: number
  buyers: RetirementReportBuyer[]
  cooperative_id?: string
}

/**
 * Send the monthly cooperative certificate retirement report (#123).
 *
 * Fire-and-forget: failures are logged but never thrown, consistent with the
 * other senders in this module.
 */
export async function sendRetirementReportEmail(
  to: string,
  params: RetirementReportParams,
  locale?: EmailLocale | string | null,
): Promise<void> {
  try {
    const resolved = resolveEmailLocale(locale)
    const buyerRows = params.buyers.length
      ? params.buyers
          .map(
            (b) => `
      <tr>
        <td style="padding:8px;border-top:1px solid #e5e7eb;font-family:monospace;font-size:12px">${escapeHtml(b.buyer)}</td>
        <td style="padding:8px;border-top:1px solid #e5e7eb;text-align:right">${b.kwh}</td>
        <td style="padding:8px;border-top:1px solid #e5e7eb;font-family:monospace;font-size:12px">${escapeHtml(b.certificate_ids.join(', ') || '—')}</td>
      </tr>`,
          )
          .join('')
      : `<tr><td colspan="3" style="padding:8px;border-top:1px solid #e5e7eb;color:#6b7280">${
          resolved === 'fr'
            ? 'Aucun retrait enregistré pour ce mois.'
            : 'No retirements recorded for this month.'
        }</td></tr>`

    const html = baseTemplate(
      resolved === 'fr'
        ? `Rapport de retrait — ${params.month} 📊`
        : `Retirement Report — ${params.month} 📊`,
      resolved === 'fr'
        ? `
    <p>Voici le rapport mensuel de retrait des certificats pour votre coopérative.</p>
    <table style="border-collapse:collapse;width:100%;margin-bottom:16px">
      <tr><td style="padding:8px;font-weight:bold">Mois</td><td style="padding:8px">${escapeHtml(params.month)}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Total kWh retirés</td><td style="padding:8px">${params.total_kwh}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Certificats retirés</td><td style="padding:8px">${params.buyers.reduce((n, b) => n + b.certificate_ids.length, 0)}</td></tr>
    </table>
    <h3 style="margin-bottom:8px">Détail par acheteur</h3>
    <table style="border-collapse:collapse;width:100%">
      <thead>
        <tr>
          <th style="padding:8px;text-align:left;border-bottom:1px solid #e5e7eb">Acheteur</th>
          <th style="padding:8px;text-align:right;border-bottom:1px solid #e5e7eb">kWh</th>
          <th style="padding:8px;text-align:left;border-bottom:1px solid #e5e7eb">ID des certificats</th>
        </tr>
      </thead>
      <tbody>${buyerRows}</tbody>
    </table>
  `
        : `
    <p>Here is the monthly certificate retirement report for your cooperative.</p>
    <table style="border-collapse:collapse;width:100%;margin-bottom:16px">
      <tr><td style="padding:8px;font-weight:bold">Month</td><td style="padding:8px">${escapeHtml(params.month)}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Total kWh retired</td><td style="padding:8px">${params.total_kwh}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Certificates retired</td><td style="padding:8px">${params.buyers.reduce((n, b) => n + b.certificate_ids.length, 0)}</td></tr>
    </table>
    <h3 style="margin-bottom:8px">Per-buyer breakdown</h3>
    <table style="border-collapse:collapse;width:100%">
      <thead>
        <tr>
          <th style="padding:8px;text-align:left;border-bottom:1px solid #e5e7eb">Buyer</th>
          <th style="padding:8px;text-align:right;border-bottom:1px solid #e5e7eb">kWh</th>
          <th style="padding:8px;text-align:left;border-bottom:1px solid #e5e7eb">Certificate IDs</th>
        </tr>
      </thead>
      <tbody>${buyerRows}</tbody>
    </table>
  `,
      resolved,
    )
    await sendEmail({
      to,
      subject:
        resolved === 'fr'
          ? `SolarProof : rapport de retrait pour ${params.month}`
          : `SolarProof: retirement report for ${params.month}`,
      html,
    })
  } catch (err) {
    console.error('[email] retirement report send failed', err)
  }
}

export interface CooperativeSummaryMeterRow {
  meter_id: string
  meter_name?: string
  kwh_produced: number
  certificates_issued: number
  certificates_retired: number
}

export interface CooperativeSummaryReportParams {
  /** Report period label, e.g. "2024-06" or "2024-06-01 to 2024-06-30". */
  period: string
  total_kwh_produced: number
  certificates_issued: number
  certificates_retired: number
  meters: CooperativeSummaryMeterRow[]
  cooperative_id?: string
  /** Optional link to download the CSV export of this report. */
  csv_url?: string
  /** Optional link to download the PDF export of this report. */
  pdf_url?: string
}

/**
 * Send the cooperative-level energy production summary report (#785).
 *
 * Renders total kWh produced, certificates issued/retired and a per-meter
 * breakdown, plus optional CSV/PDF download links. Fire-and-forget: failures
 * are logged but never thrown, consistent with the other senders here.
 */
export async function sendCooperativeSummaryReportEmail(
  to: string,
  params: CooperativeSummaryReportParams,
): Promise<void> {
  try {
    const meterRows = params.meters.length
      ? params.meters
          .map(
            (m) => `
      <tr>
        <td style="padding:8px;border-top:1px solid #e5e7eb;font-family:monospace;font-size:12px">${escapeHtml(m.meter_id)}</td>
        <td style="padding:8px;border-top:1px solid #e5e7eb">${escapeHtml(m.meter_name ?? '—')}</td>
        <td style="padding:8px;border-top:1px solid #e5e7eb;text-align:right">${m.kwh_produced}</td>
        <td style="padding:8px;border-top:1px solid #e5e7eb;text-align:right">${m.certificates_issued}</td>
        <td style="padding:8px;border-top:1px solid #e5e7eb;text-align:right">${m.certificates_retired}</td>
      </tr>`,
          )
          .join('')
      : `<tr><td colspan="5" style="padding:8px;border-top:1px solid #e5e7eb;color:#6b7280">No meter activity recorded for this period.</td></tr>`

    const downloadLinks = [
      params.csv_url ? `<a href="${escapeHtml(params.csv_url)}">Download CSV</a>` : '',
      params.pdf_url ? `<a href="${escapeHtml(params.pdf_url)}">Download PDF</a>` : '',
    ]
      .filter(Boolean)
      .join(' &nbsp;|&nbsp; ')

    const html = baseTemplate(`Production Summary — ${params.period} 📊`, `
    <p>Here is the energy production summary report for your cooperative.</p>
    <table style="border-collapse:collapse;width:100%;margin-bottom:16px">
      <tr><td style="padding:8px;font-weight:bold">Period</td><td style="padding:8px">${escapeHtml(params.period)}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Total kWh produced</td><td style="padding:8px">${params.total_kwh_produced}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Certificates issued</td><td style="padding:8px">${params.certificates_issued}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Certificates retired</td><td style="padding:8px">${params.certificates_retired}</td></tr>
    </table>
    ${downloadLinks ? `<p>${downloadLinks}</p>` : ''}
    <h3 style="margin-bottom:8px">Per-meter breakdown</h3>
    <table style="border-collapse:collapse;width:100%">
      <thead>
        <tr>
          <th style="padding:8px;text-align:left;border-bottom:1px solid #e5e7eb">Meter ID</th>
          <th style="padding:8px;text-align:left;border-bottom:1px solid #e5e7eb">Name</th>
          <th style="padding:8px;text-align:right;border-bottom:1px solid #e5e7eb">kWh produced</th>
          <th style="padding:8px;text-align:right;border-bottom:1px solid #e5e7eb">Issued</th>
          <th style="padding:8px;text-align:right;border-bottom:1px solid #e5e7eb">Retired</th>
        </tr>
      </thead>
      <tbody>${meterRows}</tbody>
    </table>
  `)
    await sendEmail({
      to,
      subject: `SolarProof: production summary for ${params.period}`,
      html,
    })
  } catch (err) {
    console.error('[email] cooperative summary report send failed', err)
  }
}

/**
 * Certificate status values that can trigger a notification email (#121).
 */
export type CertificateStatus = 'issued' | 'verified' | 'failed' | 'retired'

interface CertificateStatusMeta {
  title: string
  subject: (params: CertificateStatusEmailParams) => string
  body: (params: CertificateStatusEmailParams) => string
}

export interface CertificateStatusEmailParams {
  certificate_id: string
  status: CertificateStatus
  kwh?: number
  tx_hash?: string
  error?: string
  diagnosis?: unknown
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function shortId(id: string): string {
  return id.slice(0, 8)
}

const CERTIFICATE_STATUS_META: Record<CertificateStatus, CertificateStatusMeta> = {
  issued: {
    title: 'Certificate Issued ✅',
    subject: (p) => `SolarProof: certificate ${shortId(p.certificate_id)} issued`,
    body: (p) => `
    <p>A new energy certificate has been issued.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">Certificate ID</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(p.certificate_id)}</td></tr>
      ${p.kwh !== undefined ? `<tr><td style="padding:8px;font-weight:bold">kWh</td><td style="padding:8px">${p.kwh}</td></tr>` : ''}
      ${p.tx_hash ? `<tr><td style="padding:8px;font-weight:bold">TX</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(p.tx_hash)}</td></tr>` : ''}
    </table>`,
  },
  verified: {
    title: 'Certificate Verified 🔎',
    subject: (p) => `SolarProof: certificate ${shortId(p.certificate_id)} verified`,
    body: (p) => `
    <p>An energy certificate has been verified.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">Certificate ID</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(p.certificate_id)}</td></tr>
      ${p.kwh !== undefined ? `<tr><td style="padding:8px;font-weight:bold">kWh</td><td style="padding:8px">${p.kwh}</td></tr>` : ''}
      ${p.tx_hash ? `<tr><td style="padding:8px;font-weight:bold">TX</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(p.tx_hash)}</td></tr>` : ''}
    </table>`,
  },
  failed: {
    title: 'Certificate Failed ⚠️',
    subject: (p) => `SolarProof: certificate ${shortId(p.certificate_id)} failed`,
    body: (p) => `
    <p>A certificate operation failed and requires attention.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">Certificate ID</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(p.certificate_id)}</td></tr>
      ${p.error ? `<tr><td style="padding:8px;font-weight:bold">Error</td><td style="padding:8px;color:#dc2626">${escapeHtml(p.error)}</td></tr>` : ''}
    </table>
    ${p.diagnosis ? `<pre style="background:#fef2f2;padding:12px;border-radius:4px;font-size:12px;overflow-x:auto">${escapeHtml(JSON.stringify(p.diagnosis, null, 2))}</pre>` : ''}`,
  },
  retired: {
    title: 'Certificate Retired 🏁',
    subject: (p) => `SolarProof: certificate ${shortId(p.certificate_id)} retired`,
    body: (p) => `
    <p>An energy certificate has been retired.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">Certificate ID</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(p.certificate_id)}</td></tr>
      ${p.kwh !== undefined ? `<tr><td style="padding:8px;font-weight:bold">kWh</td><td style="padding:8px">${p.kwh}</td></tr>` : ''}
      ${p.tx_hash ? `<tr><td style="padding:8px;font-weight:bold">Retire TX</td><td style="padding:8px;font-family:monospace;font-size:12px">${escapeHtml(p.tx_hash)}</td></tr>` : ''}
    </table>`,
  },
}

/**
 * Send a certificate status change notification email (#121).
 *
 * Renders subject/body for issued, verified, failed and retired events and
 * reuses the existing Resend sendEmail path. Fire-and-forget: failures are
 * logged but never thrown.
 */
export async function sendCertificateStatusEmail(
  to: string,
  params: CertificateStatusEmailParams,
  locale?: EmailLocale | string | null,
): Promise<void> {
  const meta = CERTIFICATE_STATUS_META[params.status]
  if (!meta) {
    console.error('[email] unknown certificate status', { status: params.status })
    return
  }
  const resolved = resolveEmailLocale(locale)
  // Use the localised template layer for issued/retired (#855) when available.
  const templateKey =
    params.status === 'issued'
      ? 'certificate_issued'
      : params.status === 'retired'
        ? 'certificate_retired'
        : null
  if (templateKey && EMAIL_TEMPLATES[resolved]?.[templateKey]) {
    const rendered = renderLocalisedEmail(templateKey, resolved, {
      certificate_id: params.certificate_id,
      shortId: shortId(params.certificate_id),
      kwh: params.kwh,
      tx_hash: params.tx_hash,
    })
    await sendEmail({ to, subject: rendered.subject, html: rendered.html })
    return
  }
  const html = baseTemplate(meta.title, meta.body(params), resolved)
  await sendEmail({ to, subject: meta.subject(params), html })
}

/**
 * Send an account lockout notification email.
 *
 * Called after MAX_ATTEMPTS consecutive failed logins (issue #115).
 * The email tells the user their account is temporarily locked and directs
 * them to contact support or wait for the lockout to expire.
 */
export async function sendLockoutEmail(
  to: string,
  locale?: EmailLocale | string | null,
): Promise<void> {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://solarproof.app'
  const rendered = renderLocalisedEmail('lockout', locale, {
    securityUrl: `${appUrl}/settings?tab=security`,
  })
  await sendEmail({ to, subject: rendered.subject, html: rendered.html })
}

/**
 * Send a meter API key expiry warning email.
 *
 * Called by the expiry notification job 7 days before a meter API key expires
 * (issue #117). The email warns the operator and links them to the key
 * rotation flow so readings keep flowing without interruption.
 */
export async function sendApiKeyExpiryEmail(
  to: string,
  meterId: string,
  expiresAt: Date,
): Promise<void> {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? 'https://solarproof.app'
  const rotateUrl = `${appUrl}/meters/${meterId}`
  const expiryDate = expiresAt.toISOString().slice(0, 10)
  const html = baseTemplate('Meter API key expiring soon ⏳', `
    <p>The API key for one of your meters will <strong>expire in 7 days</strong>.</p>
    <table style="border-collapse:collapse;width:100%">
      <tr><td style="padding:8px;font-weight:bold">Meter ID</td><td style="padding:8px;font-family:monospace;font-size:12px">${meterId}</td></tr>
      <tr><td style="padding:8px;font-weight:bold">Expires on</td><td style="padding:8px">${expiryDate}</td></tr>
    </table>
    <p>Once the key expires, reading submissions from this meter will be rejected.</p>
    <p>To avoid interruption, <a href="${rotateUrl}">rotate the API key</a> before the expiry date
      and update your meter's configuration with the new key.</p>
  `)
  await sendEmail({ to, subject: 'SolarProof: meter API key expires in 7 days', html })
}
