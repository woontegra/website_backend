import { queueCallCenterDemo } from '../services/callCenter.service'
import { Request, Response } from 'express'
import { muvekkilKasaSaasDemoService } from '../services/muvekkilKasaSaasDemo.service'
import { presentPublicClientError } from '../lib/publicClientError'
import { guardDemoForm } from '../lib/demoFormGuard'

function readString(body: Record<string, unknown>, key: string): string {
  const v = body[key]
  if (v === undefined || v === null) return ''
  return String(v).trim()
}

export async function createMuvekkilKasaDemoRequest(req: Request, res: Response) {
  const guard = await guardDemoForm(req)
  if (!guard.ok) return res.status(guard.status).json(guard.body)
  const body = guard.cleanBody
  try {
    const data = await muvekkilKasaSaasDemoService.createDemoRequest({
      fullName: readString(body, 'fullName'),
      phone: readString(body, 'phone'),
      email: readString(body, 'email'),
      barAssociation: readString(body, 'barAssociation'),
      note: readString(body, 'note') || null,
    })
    await queueCallCenterDemo({
      product: 'Müvekkil Kasası',
      fullName: readString(body, 'fullName'),
      email: readString(body, 'email').toLowerCase(),
      phone: readString(body, 'phone') || null,
      details: [
        readString(body, 'barAssociation') ? `Baro: ${readString(body, 'barAssociation')}` : '',
        readString(body, 'note') ? `Not: ${readString(body, 'note')}` : '',
      ].filter(Boolean).join(' · ') || null,
    })
    return res.status(201).json({
      success: true,
      data: {
        membershipId: data.membershipId,
        demoRef: data.demoRef,
        loginUrl: data.loginUrl,
        licenseEndDate: data.licenseEndDate,
      },
    })
  } catch (e) {
    const err = e as Error & { status?: number; publicMessage?: string; code?: string }
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 500
    const message = err.publicMessage || err.message || 'Demo talebi işlenemedi'
    const presented = presentPublicClientError(err, {
      status,
      message,
      fallback: 'Demo talebi işlenemedi',
    })
    return res.status(presented.status).json({
      ...presented.body,
      ...(presented.body.message === message && err.code ? { code: err.code } : {}),
    })
  }
}
