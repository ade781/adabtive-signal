import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 4005);
const INBOX_DIR = process.env.INBOX_DIR || '/var/lib/adaptive-signal-logs/inbox';
const MAX_FILES = Math.max(1, Number(process.env.MAX_FILES || 30));
const MAX_BYTES = Math.max(1024, Number(process.env.MAX_BYTES || 1048576)); // 1 MB

fs.mkdirSync(INBOX_DIR, { recursive: true });

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function listJsonFiles() {
  const entries = fs.readdirSync(INBOX_DIR, { withFileTypes: true });
  const files = [];
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.json')) continue;
    const full = path.join(INBOX_DIR, e.name);
    try {
      const st = fs.statSync(full);
      files.push({ name: e.name, full, sizeBytes: st.size, mtimeMs: st.mtimeMs });
    } catch {
      // skip vanished file
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

function rotateInbox() {
  const files = listJsonFiles();
  while (files.length > MAX_FILES) {
    const oldest = files.pop();
    if (!oldest) break;
    try {
      fs.unlinkSync(oldest.full);
    } catch {
      // ignore unlink race
    }
  }
  return files.length;
}

function makeTimestampSlug() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && urlPath === '/api/logs/health') {
    const files = listJsonFiles();
    return sendJson(res, 200, { ok: true, count: files.length, maxFiles: MAX_FILES });
  }

  if (req.method === 'GET' && urlPath === '/api/logs') {
    const files = listJsonFiles().map((f) => {
      let summary = null;
      try {
        const parsed = JSON.parse(fs.readFileSync(f.full, 'utf8'));
        summary = {
          seed: parsed?.meta?.seed,
          simTime: parsed?.meta?.simTime,
          mode: parsed?.meta?.mode,
          focusVehicleId: parsed?.meta?.focusVehicleId ?? null,
          note: parsed?.meta?.note ?? '',
          events: Array.isArray(parsed?.events) ? parsed.events.length : 0,
        };
      } catch {
        summary = null;
      }
      return {
        filename: f.name,
        sizeBytes: f.sizeBytes,
        updatedAt: new Date(f.mtimeMs).toISOString(),
        summary,
      };
    });
    return sendJson(res, 200, { ok: true, count: files.length, maxFiles: MAX_FILES, files });
  }

  if (req.method === 'POST' && urlPath === '/api/logs') {
    const contentLength = Number(req.headers['content-length'] || 0);
    if (contentLength > MAX_BYTES) {
      return sendJson(res, 413, { ok: false, error: 'Payload exceeds 1 MB limit' });
    }

    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BYTES) {
        aborted = true;
        sendJson(res, 413, { ok: false, error: 'Payload exceeds 1 MB limit' });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      if (total === 0) {
        return sendJson(res, 400, { ok: false, error: 'Empty body' });
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return sendJson(res, 400, { ok: false, error: 'Invalid JSON payload' });
      }

      if (!parsed || typeof parsed !== 'object' || !parsed.meta || typeof parsed.meta !== 'object' || !parsed.config) {
        return sendJson(res, 400, { ok: false, error: 'Missing required meta or config object' });
      }

      const shortId = crypto.randomBytes(3).toString('hex');
      const id = `${makeTimestampSlug()}-${shortId}`;
      const filename = `${id}.json`;
      const tmpPath = path.join(INBOX_DIR, `.${filename}.tmp`);
      const finalPath = path.join(INBOX_DIR, filename);
      const output = JSON.stringify(parsed, null, 2);

      try {
        fs.writeFileSync(tmpPath, output, { encoding: 'utf8', mode: 0o644 });
        fs.renameSync(tmpPath, finalPath);
        const storedCount = rotateInbox();
        return sendJson(res, 201, {
          ok: true,
          id,
          filename,
          sizeBytes: Buffer.byteLength(output),
          storedCount,
        });
      } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
        console.error('[collector] write failed:', err);
        return sendJson(res, 500, { ok: false, error: 'Failed to store report' });
      }
    });

    req.on('error', () => {
      if (!aborted && !res.headersSent) {
        sendJson(res, 400, { ok: false, error: 'Request stream error' });
      }
    });
    return;
  }

  return sendJson(res, 404, { ok: false, error: 'Not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`[adaptive-signal-logs] listening on http://${HOST}:${PORT}, inbox=${INBOX_DIR}, maxFiles=${MAX_FILES}`);
});
