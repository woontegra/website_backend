import type { Request } from 'express'
import { getClientIp } from './clientIp'
import { verifyTurnstile } from '../controllers/koopplus.public.controller'

export type DemoFormGuardResult =
  | { ok: true; cleanBody: Record<string, unknown> }
  | { ok: false; status: number; body: { success: false; error: string; code: string } }

/**
 * Demo formları (Bilirkişi Hesap, Müvekkil Kasası): KVKK aydınlatma onayı ve Cloudflare Turnstile doğrulaması.
 * Başarılıysa kvkkConsent / turnstileToken alanları çıkarılmış gövde döner (upstream'e bu alanlar gönderilmez).
 */
export async function guardDemoForm(req: Request): Promise<DemoFormGuardResult> {
  const body = (req.body ?? {}) as Record<string, unknown>
  const { kvkkConsent, turnstileToken, ...cleanBody } = body
  if (kvkkConsent !== true) {
    return {
      ok: false,
      status: 400,
      body: { success: false, error: 'KVKK Aydınlatma Metni onayı zorunludur.', code: 'KVKK_CONSENT_REQUIRED' },
    }
  }
  const token = typeof turnstileToken === 'string' ? turnstileToken.trim().slice(0, 4096) : ''
  const result = await verifyTurnstile(token, getClientIp(req))
  if (!result.ok) {
    return {
      ok: false,
      status: 400,
      body: {
        success: false,
        error:
          result.reason === 'not_configured'
            ? 'Doğrulama servisi yapılandırılmamış.'
            : 'Robot doğrulaması başarısız. Lütfen doğrulamayı yenileyip tekrar deneyin.',
        code: 'TURNSTILE_FAILED',
      },
    }
  }
  return { ok: true, cleanBody }
}
