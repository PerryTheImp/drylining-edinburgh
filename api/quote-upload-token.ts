// Issues a one-time client token for direct browser → Vercel Blob uploads.
// Bypasses the 4.5 MB serverless-function body limit (Vercel Blob accepts
// streaming uploads up to 500 MB).
//
// Browser flow:
//   1. POST {type: 'blob.generate-client-token', payload: {pathname, ...}} here
//   2. Receive {clientToken}
//   3. Hand clientToken to @vercel/blob/client's upload() — it streams the
//      file directly to Vercel Blob using that token
//
// Legacy @vercel/node style. Edinburgh is a static Astro site (no
// @astrojs/vercel adapter), so Vercel auto-deploys this from the project
// root's api/ directory as a standalone Serverless Function.

import { handleUpload, type HandleUploadBody } from '@vercel/blob/client';
import type { VercelRequest, VercelResponse } from '@vercel/node';

const ALLOWED_EXT = new Set([
  'pdf', 'jpg', 'jpeg', 'png', 'webp', 'heic',
  'dwg', 'doc', 'docx', 'xls', 'xlsx', 'zip', 'msg', 'txt', 'csv',
]);

const ALLOWED_MIME = new Set([
  'application/pdf',
  'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif',
  'application/vnd.autocad.dwg', 'application/x-dwg', 'image/vnd.dwg', 'application/acad',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/zip', 'application/x-zip-compressed',
  'application/vnd.ms-outlook', 'application/CDFV2',
  'text/plain', 'text/csv',
]);

const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per file
const PATH_PREFIX = 'leads/edinburgh/';

const corsHeaders = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'method_not_allowed' });
    return;
  }

  const parsedBody = (req.body ?? {}) as HandleUploadBody;
  const bodyText = JSON.stringify(parsedBody);

  const proto = (req.headers['x-forwarded-proto'] as string) || 'https';
  const host = (req.headers['x-forwarded-host'] as string) || (req.headers.host as string) || 'localhost';
  const url = `${proto}://${host}${req.url || '/api/quote-upload-token'}`;

  const webHeaders = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v == null) continue;
    if (Array.isArray(v)) webHeaders.set(k, v.join(','));
    else if (k.toLowerCase() !== 'host') webHeaders.set(k, String(v));
  }
  webHeaders.set('content-type', 'application/json');

  const webRequest = new Request(url, {
    method: 'POST',
    headers: webHeaders,
    body: bodyText,
  });

  try {
    const json = await handleUpload({
      body: parsedBody,
      request: webRequest,
      onBeforeGenerateToken: async (pathname) => {
        const safe = String(pathname || '').replace(/^\/+/, '');
        if (!safe.startsWith(PATH_PREFIX)) {
          throw new Error('Pathname must start with ' + PATH_PREFIX);
        }
        if (safe.length > 250) {
          throw new Error('Pathname too long');
        }
        const ext = (safe.split('.').pop() || '').toLowerCase();
        if (!ALLOWED_EXT.has(ext)) {
          throw new Error('Unsupported file type');
        }
        return {
          maximumSizeInBytes: MAX_FILE_BYTES,
          allowedContentTypes: [...ALLOWED_MIME],
          tokenPayload: JSON.stringify({ uploadedAt: Date.now() }),
        };
      },
      onUploadCompleted: async ({ blob, tokenPayload }) => {
        try {
          const ctx = tokenPayload ? JSON.parse(tokenPayload) : {};
          console.log('blob_uploaded', { url: blob.url, pathname: blob.pathname, ...ctx });
        } catch {
          console.log('blob_uploaded', { url: blob.url, pathname: blob.pathname });
        }
      },
    });

    res.setHeader('Cache-Control', 'no-store');
    Object.entries(corsHeaders).forEach(([k, v]) => res.setHeader(k, v));
    res.status(200).json(json);
  } catch (err: any) {
    Object.entries(corsHeaders).forEach(([k, v]) => res.setHeader(k, v));
    res.setHeader('Cache-Control', 'no-store');
    res.status(400).json({ error: err?.message || 'token_failed' });
  }
}
