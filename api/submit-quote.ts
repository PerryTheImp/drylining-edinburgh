// Quote submission endpoint — receives JSON form metadata + Vercel Blob URLs
// for any attached files. The actual file upload happens client-side via
// /api/quote-upload-token → direct PUT to Vercel Blob, so this endpoint only
// sees a small JSON body (no 4.5 MB serverless body limit problem).
//
// Body shape:
//   {
//     name, phone, email, service, details, source, city, landing_path,
//     file_urls: [{ filename, url, size, mime }]
//   }
//
// Output channels (independent, both always run):
//
//   1. Apps Script → Google Sheets (Perry's master lead sheet, for invoicing
//      and marketing). Always on, configured by APPS_SCRIPT_URL.
//
//   2. SendGrid email (per-site recipient, configurable for site handover):
//      - LEAD_NOTIFY_EMAILS (comma-separated) — primary recipients
//        (e.g. the partner/contractor when the site is handed over)
//      - LEAD_NOTIFY_BCC (optional) — Perry's archive copy
//      - LEAD_NOTIFY_FROM (optional) — verified sender; defaults to a
//        leads@<domain> placeholder which must be overridden if SendGrid
//        rejects it (single-sender verification).
//
// Files ≤ INLINE_ATTACH_MAX_BYTES are downloaded from Blob and attached
// inline so the recipient has a local copy even if the Blob store is later
// migrated. Larger files stay as clickable URLs in the body.
//
// Legacy @vercel/node style. Edinburgh is a static Astro site (no
// @astrojs/vercel adapter), so Vercel auto-deploys this from the project
// root's api/ directory as a standalone Serverless Function.

import type { VercelRequest, VercelResponse } from '@vercel/node';

const APPS_SCRIPT_URL =
  process.env.APPS_SCRIPT_URL ||
  'https://script.google.com/macros/s/AKfycbx2ROgDcHu3ArLmfqPETQYCkFn_5YP6fy1WfZMbynAZsoARpnMRntm5iLlgKSFSJBkG/exec';

const FREEPHONE = '0800 820 3850';
const DEFAULT_FROM = 'leads@dryliningedinburgh.co.uk';

// Per-file inline attachment cap. SendGrid's v3 API tops out at ~30 MB
// total message size, so we leave headroom for HTML/text body and headers.
const INLINE_ATTACH_MAX_BYTES = 18 * 1024 * 1024; // 18 MB per file

const corsHeaders = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

function asString(v: any, max = 500): string {
  if (v == null) return '';
  const s = String(v);
  return s.length > max ? s.slice(0, max) : s;
}

function parseEmailList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s));
}

function humanSize(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function fetchAsBase64(url: string, maxBytes: number): Promise<{ content: string; mime: string } | null> {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const buf = await r.arrayBuffer();
    if (buf.byteLength > maxBytes) return null;
    const mime = r.headers.get('content-type') || 'application/octet-stream';
    return {
      content: Buffer.from(buf).toString('base64'),
      mime: mime.split(';')[0].trim(),
    };
  } catch {
    return null;
  }
}

async function sendNotificationEmail(payload: any): Promise<void> {
  const apiKey = process.env.SENDGRID_API_KEY;
  const recipients = parseEmailList(process.env.LEAD_NOTIFY_EMAILS);
  const bcc = parseEmailList(process.env.LEAD_NOTIFY_BCC);
  const from = process.env.LEAD_NOTIFY_FROM || DEFAULT_FROM;

  if (!apiKey) {
    console.warn('sendgrid_skipped: SENDGRID_API_KEY not set — email channel disabled');
    return;
  }
  if (recipients.length === 0) {
    console.warn('sendgrid_skipped: LEAD_NOTIFY_EMAILS empty — no recipient to send to');
    return;
  }

  const files = (payload.file_urls || []) as Array<{ filename: string; url: string; size: number; mime: string }>;

  // Try to attach small files inline; skip large ones (they stay as URLs).
  const attachments: Array<{ content: string; filename: string; type: string; disposition: string }> = [];
  const filesAttached: string[] = [];
  const filesUrlOnly: Array<{ filename: string; url: string; size: number; mime: string }> = [];

  for (const f of files) {
    if (!f.url) continue;
    if ((f.size || 0) > INLINE_ATTACH_MAX_BYTES) {
      filesUrlOnly.push(f);
      continue;
    }
    const dl = await fetchAsBase64(f.url, INLINE_ATTACH_MAX_BYTES);
    if (!dl) {
      filesUrlOnly.push(f);
      continue;
    }
    attachments.push({
      content: dl.content,
      filename: f.filename || 'attachment',
      type: dl.mime,
      disposition: 'attachment',
    });
    filesAttached.push(f.filename || 'attachment');
  }

  const fileLines = (list: typeof files) =>
    list.length
      ? list.map((f, i) => `  ${i + 1}. ${f.filename} (${humanSize(f.size)}) — ${f.url}`).join('\n')
      : '  (none)';

  const subject = `New quote lead: ${asString(payload.name) || 'Unknown'} — ${asString(payload.service) || 'General'}`;
  const text = [
    `New quote submission from ${asString(payload.landing_path) || 'the site'}.`,
    '',
    `Name:    ${asString(payload.name)}`,
    `Phone:   ${asString(payload.phone)}`,
    `Email:   ${asString(payload.email)}`,
    `Service: ${asString(payload.service)}`,
    `City:    ${asString(payload.city)}`,
    `Source:  ${asString(payload.source)}`,
    '',
    'Details:',
    asString(payload.details),
    '',
    'Attachments:',
    fileLines(files),
    filesAttached.length
      ? `\n(${filesAttached.length} attached inline, ${filesUrlOnly.length} as URL — open links to download)`
      : '',
    '',
    `Reply directly to this email or call FREEPHONE ${FREEPHONE}.`,
  ]
    .filter(Boolean)
    .join('\n');

  const html = `
    <div style="font-family:system-ui,sans-serif;line-height:1.5;color:#222;max-width:680px">
      <h2 style="margin:0 0 16px">New quote submission</h2>
      <p style="color:#666;margin:0 0 16px">From <code>${asString(payload.landing_path) || '/'}</code></p>
      <table style="border-collapse:collapse">
        <tr><td style="padding:4px 12px 4px 0;color:#666">Name</td><td><strong>${asString(payload.name)}</strong></td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666">Phone</td><td><a href="tel:${asString(payload.phone)}">${asString(payload.phone)}</a></td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666">Email</td><td><a href="mailto:${asString(payload.email)}">${asString(payload.email)}</a></td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666">Service</td><td>${asString(payload.service)}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666">City</td><td>${asString(payload.city)}</td></tr>
        <tr><td style="padding:4px 12px 4px 0;color:#666">Source</td><td>${asString(payload.source)}</td></tr>
      </table>
      <h3 style="margin:24px 0 8px">Details</h3>
      <pre style="white-space:pre-wrap;background:#f6f6f6;padding:12px;border-radius:6px;font-family:inherit;margin:0">${asString(payload.details)}</pre>
      <h3 style="margin:24px 0 8px">Attachments (${files.length})</h3>
      ${
        files.length
          ? `<ol style="padding-left:20px">${files
              .map(
                (f) =>
                  `<li><a href="${f.url}">${f.filename}</a> <span style="color:#666">(${humanSize(f.size)})</span>${
                    filesAttached.includes(f.filename || 'attachment') ? ' <span style="color:#15803d">· attached</span>' : ''
                  }</li>`
              )
              .join('')}</ol>`
          : '<p style="color:#999">No attachments.</p>'
      }
      <p style="margin-top:24px;color:#666">Reply directly or call FREEPHONE ${FREEPHONE}.</p>
    </div>
  `.trim();

  try {
    const sg = await import('@sendgrid/mail');
    sg.default.setApiKey(apiKey);
    await sg.default.send({
      to: recipients,
      ...(bcc.length ? { bcc } : {}),
      from,
      subject,
      text,
      html,
      replyTo: asString(payload.email) || undefined,
      ...(attachments.length ? { attachments } : {}),
    });
    console.log('sendgrid_sent', {
      recipients,
      bcc,
      file_count: files.length,
      attached: attachments.length,
      url_only: filesUrlOnly.length,
    });
  } catch (err: any) {
    console.error('sendgrid_failed', err?.message || err);
  }
}

async function forwardToAppsScript(payload: any): Promise<{ ok: boolean; status?: number }> {
  const body = JSON.stringify(payload);
  try {
    const r = await fetch(APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'content-type': 'text/plain;charset=utf-8' },
      body,
    });
    return { ok: r.ok, status: r.status };
  } catch (err: any) {
    console.error('apps_script_forward_failed', err?.message || err);
    return { ok: false };
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }

  const body = (req.body || {}) as Record<string, any>;
  const payload = {
    name: asString(body.name),
    phone: asString(body.phone),
    email: asString(body.email),
    service: asString(body.service),
    details: asString(body.details, 5000),
    source: asString(body.source) || 'dryliningedinburgh.co.uk',
    city: asString(body.city) || 'Edinburgh',
    landing_path: asString(body.landing_path),
    upload_id: asString(body.upload_id),
    file_urls: Array.isArray(body.file_urls) ? body.file_urls : [],
    form_variant: asString(body.form_variant) || 'with-attachments',
    submitted_at: new Date().toISOString(),
  };

  if (!payload.name && !payload.phone && !payload.email) {
    res.status(400).json({ error: 'missing_contact' });
    return;
  }

  const [forward] = await Promise.all([
    forwardToAppsScript(payload),
    sendNotificationEmail(payload),
  ]);

  Object.entries(corsHeaders).forEach(([k, v]) => res.setHeader(k, v));
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({
    ok: true,
    forwarded: forward.ok,
    file_count: payload.file_urls.length,
  });
}
