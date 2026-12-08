import { failure, json } from '../lib/http';
import type { Env } from '../types';

/**
 * Restores the "Request access" lead-capture functionality that existed on
 * the old chainlake-web (Cloudflare Pages Function -> Supabase, see
 * chainlake-web/docs/supabase-leads.sql and functions/api/lead.js), but
 * backed by this gateway's own Aiven Postgres instead of a separate
 * Supabase project. Schema lives in migrations-pg/0001_init.sql's `leads`
 * table.
 *
 * This is deliberately public and unauthenticated -- called from
 * chainlake-site (a static Cloudflare Pages export) before the visitor has
 * any Zitadel session or console identity. See server.ts's early bypass
 * for POST /api/public/leads, which reaches this handler before the
 * verifyBrowserIdentity/verifyConsoleIdentity check that every other route
 * goes through.
 *
 * Anti-abuse here is intentionally lighter than the old Turnstile-backed
 * version: a honeypot field, a minimum time-on-form check, and a
 * short per-email/per-IP cooldown queried against this same table. No
 * Turnstile site/secret key is configured for chainlake-site as of this
 * change -- if abuse becomes a real problem, that's the next thing to add,
 * not a reason to ship nothing now.
 */

const REQUEST_TYPES = new Set(['access_request', 'contact', 'waitlist']);

function normalize(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function getClientIp(request: Request): string {
  const headerIp = normalize(request.headers.get('cf-connecting-ip'));
  if (headerIp) return headerIp;
  const forwardedFor = normalize(request.headers.get('x-forwarded-for'));
  return forwardedFor ? forwardedFor.split(',')[0].trim() : '';
}

export async function handleCreateLead(env: Env, request: Request): Promise<Response> {
  if (request.method !== 'POST') return failure('Method not allowed.', 405);

  let payload: Record<string, unknown>;
  try {
    payload = await request.json();
  } catch {
    return failure('Invalid request body.', 400);
  }

  // Honeypot: a field real browsers never fill in because it's not
  // visually rendered (see RequestAccessDialog on the site side). Any
  // non-empty value here is a bot.
  if (normalize(payload.website)) {
    return json({ success: true, data: { ok: true } }); // pretend success, don't tip off the bot
  }

  const requestType = normalize(payload.request_type) || 'access_request';
  if (!REQUEST_TYPES.has(requestType)) return failure('Invalid request type.', 400);

  const name = normalize(payload.name);
  const email = normalize(payload.email).toLowerCase();
  const company = normalize(payload.company);
  const useCase = normalize(payload.use_case);
  const message = normalize(payload.message);
  const sourcePath = normalize(payload.source_path) || '/';
  const formStartedAt = Number(payload.form_started_at);

  if (!name || !email || !isValidEmail(email)) {
    return failure('Please provide a valid name and email address.', 400);
  }

  if (!Number.isFinite(formStartedAt)) {
    return failure('Form timing is invalid. Please reload and try again.', 400);
  }
  if (Date.now() - formStartedAt < 2500) {
    return failure('Please take a moment before submitting again.', 429);
  }

  const remoteIp = getClientIp(request);
  const userAgent = normalize(request.headers.get('user-agent'));

  const emailCooldownSince = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const recentByEmail = await env.DB.prepare(
    `SELECT id FROM leads WHERE email = ? AND created_at >= ? LIMIT 1`
  )
    .bind(email, emailCooldownSince)
    .first<{ id: string }>();
  if (recentByEmail) {
    return failure('This email was submitted recently. Please wait a little before trying again.', 429);
  }

  if (remoteIp) {
    const ipCooldownSince = new Date(Date.now() - 60 * 1000).toISOString();
    const recentByIp = await env.DB.prepare(
      `SELECT id FROM leads WHERE ip_address = ? AND created_at >= ? LIMIT 1`
    )
      .bind(remoteIp, ipCooldownSince)
      .first<{ id: string }>();
    if (recentByIp) {
      return failure('This network has submitted recently. Please wait a moment and try again.', 429);
    }
  }

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO leads (id, request_type, name, email, company, use_case, message, source_path, ip_address, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(id, requestType, name, email, company || null, useCase || null, message || null, sourcePath, remoteIp || null, userAgent || null, now)
    .run();

  return json({ success: true, data: { id, message: 'Thanks -- we received your request and will follow up shortly.' } });
}
