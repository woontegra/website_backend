import { escapeMailHtml } from '../lib/mailHtmlLayout'

/**
 * Mail merkezi: bloklarla tasarlanan e-postalar.
 * Panelde kurulan tasarım (tema + bloklar) e-posta programlarında düzgün görünen tablo tabanlı HTML'e çevrilir.
 */

export type EmailTheme = 'kurumsal' | 'lacivert' | 'minimal' | 'bant'

export type EmailBlock =
  | { type: 'heading'; text: string; size?: 'lg' | 'md'; align?: 'left' | 'center' }
  | { type: 'text'; text: string }
  | { type: 'button'; label: string; url: string; align?: 'left' | 'center' }
  | { type: 'image'; url: string; alt?: string; link?: string }
  | { type: 'highlight'; title: string; text: string }
  | { type: 'features'; items: { title: string; text: string }[] }
  | { type: 'quote'; text: string; author: string }
  | { type: 'divider' }
  | { type: 'spacer'; size?: 'sm' | 'md' | 'lg' }
  | { type: 'signature'; name: string; title: string; phone: string }

export type EmailDesign = { theme: EmailTheme; preheader: string; blocks: EmailBlock[] }

type ThemeDef = {
  accent: string
  accentSoft: string
  heading: string
  text: string
  muted: string
  page: string
  headingFont: string
  bodyFont: string
  topBar: boolean
  logoAlign: 'left' | 'center'
  hero: boolean
}

const SANS = 'Arial,Helvetica,sans-serif'
const SERIF = "Georgia,'Times New Roman',serif"

export const THEMES: Record<EmailTheme, ThemeDef> = {
  kurumsal: {
    accent: '#16a34a', accentSoft: '#f0fdf4', heading: '#0f172a', text: '#1e293b', muted: '#64748b', page: '#eef1f4',
    headingFont: SANS, bodyFont: SANS, topBar: true, logoAlign: 'left', hero: false,
  },
  lacivert: {
    accent: '#1f3b63', accentSoft: '#eef3fa', heading: '#13253f', text: '#1e293b', muted: '#64748b', page: '#e9edf3',
    headingFont: SERIF, bodyFont: SANS, topBar: true, logoAlign: 'left', hero: false,
  },
  minimal: {
    accent: '#111827', accentSoft: '#f3f4f6', heading: '#111827', text: '#374151', muted: '#6b7280', page: '#ffffff',
    headingFont: SANS, bodyFont: SANS, topBar: false, logoAlign: 'center', hero: false,
  },
  bant: {
    accent: '#0f766e', accentSoft: '#f0fdfa', heading: '#0f172a', text: '#1e293b', muted: '#64748b', page: '#eef1f4',
    headingFont: SANS, bodyFont: SANS, topBar: false, logoAlign: 'left', hero: true,
  },
}

const str = (v: unknown, max: number) => String(v ?? '').slice(0, max)
const okUrl = (v: unknown) => {
  const u = String(v ?? '').trim()
  return /^https:\/\//i.test(u) || u.startsWith('/uploads/') ? u.slice(0, 1000) : ''
}

/** Panelden gelen tasarımı doğrular; tanınmayan bloklar atılır. Boşsa null döner. */
export function sanitizeDesign(raw: unknown): EmailDesign | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const theme = (Object.keys(THEMES).includes(String(o.theme)) ? o.theme : 'kurumsal') as EmailTheme
  const blocks: EmailBlock[] = []
  for (const item of Array.isArray(o.blocks) ? o.blocks.slice(0, 40) : []) {
    const b = (item ?? {}) as Record<string, unknown>
    switch (b.type) {
      case 'heading':
        blocks.push({ type: 'heading', text: str(b.text, 300), size: b.size === 'md' ? 'md' : 'lg', align: b.align === 'center' ? 'center' : 'left' })
        break
      case 'text':
        blocks.push({ type: 'text', text: str(b.text, 10000) })
        break
      case 'button':
        blocks.push({ type: 'button', label: str(b.label, 80), url: okUrl(b.url), align: b.align === 'left' ? 'left' : 'center' })
        break
      case 'image':
        blocks.push({ type: 'image', url: okUrl(b.url), alt: str(b.alt, 200), link: okUrl(b.link) })
        break
      case 'highlight':
        blocks.push({ type: 'highlight', title: str(b.title, 200), text: str(b.text, 3000) })
        break
      case 'features':
        blocks.push({
          type: 'features',
          items: (Array.isArray(b.items) ? b.items.slice(0, 8) : []).map((x) => {
            const i = (x ?? {}) as Record<string, unknown>
            return { title: str(i.title, 150), text: str(i.text, 600) }
          }),
        })
        break
      case 'quote':
        blocks.push({ type: 'quote', text: str(b.text, 1500), author: str(b.author, 150) })
        break
      case 'divider':
        blocks.push({ type: 'divider' })
        break
      case 'spacer':
        blocks.push({ type: 'spacer', size: b.size === 'sm' || b.size === 'lg' ? b.size : 'md' })
        break
      case 'signature':
        blocks.push({ type: 'signature', name: str(b.name, 120), title: str(b.title, 150), phone: str(b.phone, 60) })
        break
      default:
        break
    }
  }
  if (!blocks.length) return null
  return { theme, preheader: str(o.preheader, 200), blocks }
}

/** Tasarımdaki tüm yazılara kişiselleştirme ({{ad}}, {{kurum}}) uygular. */
export function mapDesignText(design: EmailDesign, fill: (s: string) => string): EmailDesign {
  return {
    ...design,
    preheader: fill(design.preheader),
    blocks: design.blocks.map((b) => {
      switch (b.type) {
        case 'heading':
        case 'text':
          return { ...b, text: fill(b.text) }
        case 'button':
          return { ...b, label: fill(b.label) }
        case 'highlight':
          return { ...b, title: fill(b.title), text: fill(b.text) }
        case 'features':
          return { ...b, items: b.items.map((i) => ({ title: fill(i.title), text: fill(i.text) })) }
        case 'quote':
          return { ...b, text: fill(b.text), author: fill(b.author) }
        case 'signature':
          return { ...b, name: fill(b.name), title: fill(b.title) }
        default:
          return b
      }
    }),
  }
}

function inline(text: string, t: ThemeDef): string {
  return escapeMailHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, `<a href="$2" style="color:${t.accent};text-decoration:underline;">$1</a>`)
    .replace(/\n/g, '<br/>')
}

function paragraphs(text: string, t: ThemeDef): string {
  return text
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const lines = p.split('\n')
      if (lines.every((l) => /^-\s+/.test(l))) {
        const rows = lines
          .map(
            (l) => `<tr><td valign="top" style="padding:4px 10px 4px 0;font-family:${t.bodyFont};font-size:15px;font-weight:700;color:${t.accent};">&#10003;</td>
              <td style="padding:4px 0;font-family:${t.bodyFont};font-size:15px;line-height:1.6;color:${t.text};">${inline(l.replace(/^-\s+/, ''), t)}</td></tr>`,
          )
          .join('')
        return `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:0 0 16px;">${rows}</table>`
      }
      return `<p style="margin:0 0 16px;font-family:${t.bodyFont};font-size:15px;line-height:1.7;color:${t.text};">${inline(p, t)}</p>`
    })
    .join('')
}

function buttonHtml(label: string, url: string, align: string, t: ThemeDef): string {
  if (!label.trim() || !url) return ''
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:8px 0 22px;"><tr><td align="${align}">
    <table role="presentation" cellspacing="0" cellpadding="0"><tr><td style="border-radius:6px;background:${t.accent};">
      <a href="${escapeMailHtml(url)}" style="display:inline-block;padding:14px 32px;font-family:${t.bodyFont};font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;">${escapeMailHtml(label.trim())}</a>
    </td></tr></table></td></tr></table>`
}

function blockHtml(b: EmailBlock, t: ThemeDef, abs: (u: string) => string): string {
  switch (b.type) {
    case 'heading': {
      if (!b.text.trim()) return ''
      const size = b.size === 'md' ? 19 : 25
      return `<h${b.size === 'md' ? 2 : 1} style="margin:0 0 14px;font-family:${t.headingFont};font-size:${size}px;line-height:1.3;font-weight:700;color:${t.heading};text-align:${b.align ?? 'left'};">${inline(b.text, t)}</h${b.size === 'md' ? 2 : 1}>`
    }
    case 'text':
      return paragraphs(b.text, t)
    case 'button':
      return buttonHtml(b.label, b.url ? abs(b.url) : '', b.align ?? 'center', t)
    case 'image': {
      if (!b.url) return ''
      const img = `<img src="${escapeMailHtml(abs(b.url))}" alt="${escapeMailHtml(b.alt ?? '')}" width="520" style="display:block;width:100%;max-width:520px;height:auto;border:0;border-radius:6px;" />`
      return `<div style="margin:0 0 20px;">${b.link ? `<a href="${escapeMailHtml(abs(b.link))}">${img}</a>` : img}</div>`
    }
    case 'highlight':
      return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:4px 0 20px;background:${t.accentSoft};border-left:4px solid ${t.accent};border-radius:6px;">
        <tr><td style="padding:16px 20px;">
          ${b.title.trim() ? `<div style="margin:0 0 6px;font-family:${t.headingFont};font-size:16px;font-weight:700;color:${t.heading};">${inline(b.title, t)}</div>` : ''}
          <div style="font-family:${t.bodyFont};font-size:14px;line-height:1.65;color:${t.text};">${inline(b.text, t)}</div>
        </td></tr></table>`
    case 'features': {
      const rows = b.items
        .filter((i) => i.title.trim() || i.text.trim())
        .map(
          (i) => `<tr><td valign="top" width="34" style="padding:0 0 14px;">
              <div style="width:24px;height:24px;line-height:24px;border-radius:12px;background:${t.accent};color:#ffffff;text-align:center;font-family:${SANS};font-size:13px;font-weight:700;">&#10003;</div>
            </td><td valign="top" style="padding:0 0 14px;">
              <div style="font-family:${t.bodyFont};font-size:15px;font-weight:700;color:${t.heading};">${inline(i.title, t)}</div>
              ${i.text.trim() ? `<div style="margin-top:2px;font-family:${t.bodyFont};font-size:14px;line-height:1.6;color:${t.muted};">${inline(i.text, t)}</div>` : ''}
            </td></tr>`,
        )
        .join('')
      return rows ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:4px 0 10px;">${rows}</table>` : ''
    }
    case 'quote':
      return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:4px 0 20px;"><tr><td style="padding:4px 0 4px 18px;border-left:3px solid ${t.accent};">
        <div style="font-family:${SERIF};font-size:16px;font-style:italic;line-height:1.6;color:${t.text};">&ldquo;${inline(b.text, t)}&rdquo;</div>
        ${b.author.trim() ? `<div style="margin-top:6px;font-family:${t.bodyFont};font-size:13px;color:${t.muted};">&mdash; ${inline(b.author, t)}</div>` : ''}
      </td></tr></table>`
    case 'divider':
      return `<div style="margin:6px 0 22px;height:1px;line-height:1px;font-size:0;background:#e5e7eb;">&nbsp;</div>`
    case 'spacer':
      return `<div style="height:${b.size === 'sm' ? 8 : b.size === 'lg' ? 36 : 20}px;line-height:1px;font-size:0;">&nbsp;</div>`
    case 'signature':
      return `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:8px 0 6px;"><tr><td style="padding-top:14px;border-top:2px solid ${t.accent};">
        <div style="font-family:${t.headingFont};font-size:15px;font-weight:700;color:${t.heading};">${inline(b.name, t)}</div>
        ${b.title.trim() ? `<div style="font-family:${t.bodyFont};font-size:13px;color:${t.muted};">${inline(b.title, t)}</div>` : ''}
        ${b.phone.trim() ? `<div style="font-family:${t.bodyFont};font-size:13px;color:${t.muted};">${escapeMailHtml(b.phone)}</div>` : ''}
      </td></tr></table>`
    default:
      return ''
  }
}

/** Tasarımın tamamını e-posta HTML'ine çevirir. */
export function renderDesignDocument(input: {
  design: EmailDesign
  subject: string
  logoUrl: string | null
  footerHtml: string
  extraHtml: string
  absoluteUrl: (u: string) => string
}): string {
  const t = THEMES[input.design.theme]
  const blocks = [...input.design.blocks]
  let hero = ''
  if (t.hero) {
    const i = blocks.findIndex((b) => b.type === 'heading')
    const h = i >= 0 ? (blocks.splice(i, 1)[0] as Extract<EmailBlock, { type: 'heading' }>) : null
    hero = `<tr><td style="padding:34px 40px;background:${t.accent};">
      <div style="font-family:${t.headingFont};font-size:26px;line-height:1.3;font-weight:700;color:#ffffff;">${inline(h?.text || input.subject, t)}</div>
    </td></tr>`
  }
  const logo = input.logoUrl
    ? `<img src="${escapeMailHtml(input.logoUrl)}" alt="Woontegra" width="150" style="display:${t.logoAlign === 'center' ? 'inline-block' : 'block'};max-width:150px;height:auto;border:0;outline:none;" />`
    : `<span style="font-family:${SANS};font-size:28px;font-weight:700;"><span style="color:#16a34a;">woon</span><span style="color:#1f3b63;">tegra</span></span>`
  // Doküman ve kupon kutusu imzanın üstünde dursun: son blok imzaysa ondan önce eklenir.
  const sigIndex = blocks.length && blocks[blocks.length - 1].type === 'signature' ? blocks.length - 1 : blocks.length
  const body =
    blocks.slice(0, sigIndex).map((b) => blockHtml(b, t, input.absoluteUrl)).join('') +
    input.extraHtml +
    blocks.slice(sigIndex).map((b) => blockHtml(b, t, input.absoluteUrl)).join('')
  const pre = input.design.preheader.trim()
  const cardBorder = input.design.theme === 'minimal' ? '0' : '1px solid #dfe4ea'
  return `<!doctype html>
<html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeMailHtml(input.subject)}</title></head>
<body style="margin:0;padding:0;background:${t.page};">
${pre ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escapeMailHtml(pre)}</div>` : ''}
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${t.page};"><tr><td align="center" style="padding:32px 12px;">
  <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="width:100%;max-width:600px;background:#ffffff;border:${cardBorder};border-radius:10px;overflow:hidden;">
    ${t.topBar ? `<tr><td style="height:5px;line-height:5px;font-size:0;background:${t.accent};">&nbsp;</td></tr>` : ''}
    <tr><td align="${t.logoAlign}" style="padding:24px 40px 18px;${t.hero ? '' : 'border-bottom:1px solid #eef1f4;'}">${logo}</td></tr>
    ${hero}
    <tr><td style="padding:30px 40px 14px;">${body}</td></tr>
    <tr><td style="padding:20px 40px;background:#f8fafc;border-top:1px solid #eef1f4;">${input.footerHtml}</td></tr>
  </table>
</td></tr></table>
</body></html>`
}

/** Tasarımın düz metin hali (HTML göstermeyen e-posta programları için). */
export function designToText(design: EmailDesign, abs: (u: string) => string): string {
  const out: string[] = []
  for (const b of design.blocks) {
    switch (b.type) {
      case 'heading':
      case 'text':
        if (b.text.trim()) out.push(b.text.replace(/\*\*/g, ''))
        break
      case 'button':
        if (b.label.trim() && b.url) out.push(`${b.label}: ${abs(b.url)}`)
        break
      case 'highlight':
        out.push([b.title, b.text].filter((x) => x.trim()).join('\n'))
        break
      case 'features':
        out.push(b.items.map((i) => `- ${i.title}${i.text ? `: ${i.text}` : ''}`).join('\n'))
        break
      case 'quote':
        out.push(`"${b.text}"${b.author ? ` — ${b.author}` : ''}`)
        break
      case 'signature':
        out.push([b.name, b.title, b.phone].filter((x) => x.trim()).join('\n'))
        break
      default:
        break
    }
  }
  return out.filter(Boolean).join('\n\n')
}
