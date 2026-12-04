import http from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { readFile, writeFile, mkdir, chmod } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stdin, stdout } from 'node:process';

export function parseArgs(argv) {
  const opts = {
    credentialsFile: process.env.DRIVE_CREDENTIALS_FILE || '',
    outFile: process.env.DRIVE_AUTH_OUT_FILE || '',
    createFolder: process.env.DRIVE_CREATE_FOLDER || '',
    timeoutSeconds: 300,
    noPrintToken: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--credentials-file' && argv[i + 1]) opts.credentialsFile = argv[++i];
    else if (arg === '--out-file' && argv[i + 1]) opts.outFile = argv[++i];
    else if (arg === '--create-folder' && argv[i + 1]) opts.createFolder = argv[++i];
    else if (arg === '--timeout-seconds' && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 30 && parsed <= 1800) opts.timeoutSeconds = parsed;
    } else if (arg === '--no-print-token') opts.noPrintToken = true;
  }
  return opts;
}

export function parseCredentialsJson(rawText) {
  const parsed = JSON.parse(rawText);
  const block = parsed.web || parsed.installed || parsed;
  const clientId = String(block.client_id || block.clientId || block.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = String(block.client_secret || block.clientSecret || block.GOOGLE_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) {
    throw new Error('Credentials file must contain client_id and client_secret (web, installed, or flat JSON).');
  }
  return { clientId, clientSecret };
}

export function maskSecret(value) {
  const text = String(value || '');
  if (!text) return '(empty)';
  if (text.length <= 8) return `*** (len ${text.length})`;
  return `${text.slice(0, 4)}...${text.slice(-4)} (len ${text.length})`;
}

export function formatPrivateOutput(filePath, values) {
  const clean = {};
  for (const [k, v] of Object.entries(values)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      clean[k] = String(v).replace(/[\r\n]/g, '').trim();
    }
  }
  if (extname(filePath).toLowerCase() === '.json') {
    return `${JSON.stringify(clean, null, 2)}\n`;
  }
  return `${Object.entries(clean).map(([k, v]) => `${k}=${v}`).join('\n')}\n`;
}

export async function writePrivateFile(filePath, values) {
  const target = resolve(filePath);
  await mkdir(dirname(target), { recursive: true });
  const content = formatPrivateOutput(target, values);
  await writeFile(target, content, { encoding: 'utf8', mode: 0o600 });
  await chmod(target, 0o600).catch(() => {});
  return target;
}

export async function ensureDriveFolder(accessToken, folderName, { fetchImpl = globalThis.fetch, apiOrigin = 'https://www.googleapis.com' } = {}) {
  const cleanName = String(folderName || '').trim();
  if (!cleanName) throw new Error('Folder name must not be empty.');
  const escaped = cleanName.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const q = `'root' in parents and name = '${escaped}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
  const listRes = await fetchImpl(`${apiOrigin}/drive/v3/files?${new URLSearchParams({ q, fields: 'files(id,name)', pageSize: '5' })}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15000)
  });
  if (!listRes.ok) throw new Error(`Drive folder lookup failed (HTTP ${listRes.status}).`);
  const listData = await listRes.json();
  if (listData.files?.length && listData.files[0].id) {
    return { id: listData.files[0].id, name: listData.files[0].name || cleanName, created: false };
  }
  const createRes = await fetchImpl(`${apiOrigin}/drive/v3/files?fields=id,name`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: cleanName, mimeType: 'application/vnd.google-apps.folder' }),
    signal: AbortSignal.timeout(15000)
  });
  if (!createRes.ok) throw new Error(`Drive folder creation failed (HTTP ${createRes.status}).`);
  const created = await createRes.json();
  if (!created?.id) throw new Error('Drive folder creation did not return an ID.');
  return { id: created.id, name: created.name || cleanName, created: true };
}

async function runCli() {
  const opts = parseArgs(process.argv.slice(2));
  let clientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
  let clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim();

  if (opts.credentialsFile) {
    const raw = await readFile(opts.credentialsFile, 'utf8');
    ({ clientId, clientSecret } = parseCredentialsJson(raw));
  } else if (!clientId || !clientSecret) {
    const input = createInterface({ input: stdin, output: stdout });
    try {
      if (!clientId) clientId = (await input.question('Google OAuth client ID: ')).trim();
      if (!clientSecret) clientSecret = (await input.question('Google OAuth client secret (local only): ')).trim();
    } finally {
      input.close();
    }
  }
  if (!clientId || !clientSecret) throw new Error('Both OAuth credentials are required.');

  const redirect = 'http://localhost:3456/callback';
  const state = randomBytes(32).toString('hex');
  const verifier = randomBytes(32).toString('base64url');
  const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  auth.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect,
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    scope: 'https://www.googleapis.com/auth/drive',
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256'
  }).toString();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, redirect);
    if (url.pathname !== '/callback') { res.writeHead(404).end(); return; }
    const received = url.searchParams.get('state') || '';
    if (received.length !== state.length || !timingSafeEqual(Buffer.from(received), Buffer.from(state))) {
      res.writeHead(400).end('Invalid OAuth state.');
      return;
    }
    if (url.searchParams.has('error')) {
      res.writeHead(400).end('Authorization cancelled.');
      server.close();
      return;
    }
    try {
      const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: url.searchParams.get('code') || '',
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirect,
          grant_type: 'authorization_code',
          code_verifier: verifier
        }),
        signal: AbortSignal.timeout(20000)
      });
      const data = await response.json();
      if (!response.ok || !data.refresh_token) {
        throw new Error(`No refresh token returned (HTTP ${response.status}${data.error ? `: ${data.error}` : ''}). Check credentials and consent.`);
      }

      let folderInfo = null;
      if (opts.createFolder && data.access_token) {
        folderInfo = await ensureDriveFolder(data.access_token, opts.createFolder);
      }

      if (opts.outFile) {
        const savedPath = await writePrivateFile(opts.outFile, {
          GOOGLE_CLIENT_ID: clientId,
          GOOGLE_CLIENT_SECRET: clientSecret,
          GOOGLE_REFRESH_TOKEN: data.refresh_token,
          ...(folderInfo?.id ? { GOOGLE_DRIVE_FOLDER_ID: folderInfo.id } : {})
        });
        console.log(`\nGOOGLE_REFRESH_TOKEN captured (${maskSecret(data.refresh_token)}) -> saved privately to ${savedPath}`);
        if (folderInfo) {
          console.log(`GOOGLE_DRIVE_FOLDER_ID=${folderInfo.id} (${folderInfo.created ? 'created' : 'reused'} folder "${folderInfo.name}")`);
        }
      } else if (opts.noPrintToken) {
        console.log(`\nGOOGLE_REFRESH_TOKEN captured (${maskSecret(data.refresh_token)}). Use --out-file to persist privately.`);
        if (folderInfo) {
          console.log(`GOOGLE_DRIVE_FOLDER_ID=${folderInfo.id} (${folderInfo.created ? 'created' : 'reused'} folder "${folderInfo.name}")`);
        }
      } else {
        console.log(`\nGOOGLE_REFRESH_TOKEN=${data.refresh_token}\nStore this privately in your environment. Do not commit it.`);
        if (folderInfo) {
          console.log(`GOOGLE_DRIVE_FOLDER_ID=${folderInfo.id}`);
        }
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
        .end('Authorization complete. Return to the terminal and close this tab.');
    } catch (error) {
      console.error(error.message);
      res.writeHead(500).end('Token exchange failed. Check the terminal.');
    } finally {
      server.close();
    }
  });

  server.listen(3456, 'localhost', () => {
    console.log(`Open this URL in your browser:\n${auth}\nWaiting at ${redirect} (timeout ${opts.timeoutSeconds}s)`);
  });
  const timeout = setTimeout(() => {
    console.error('Timed out waiting for OAuth callback.');
    server.close();
  }, opts.timeoutSeconds * 1000);
  timeout.unref();
  server.on('close', () => clearTimeout(timeout));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch(error => {
    console.error(error.message || String(error));
    process.exitCode = 1;
  });
}
