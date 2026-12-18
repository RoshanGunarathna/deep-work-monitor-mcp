/**
 * Deep Work Monitor - local MCP server (roadmap U.1).
 *
 * Runs on the user's machine over stdio. Blocks, notes and shutdown reflections are decrypted and
 * encrypted here with the user's vault passphrase, so the Deep Work Monitor server only receives
 * ciphertext. The one exception is a public share link with showContents: true, which by the
 * user's choice carries readable titles.
 *
 * Env:
 *   DWM_BASE_URL          app URL (default http://localhost:3000); HTTPS required unless localhost
 *   DWM_TOKEN             personal access token from Settings -> Connect Claude (MCP)
 *   DWM_VAULT_PASSPHRASE  vault passphrase (needed when the account has a vault)
 *   DWM_BYPASS_SECRET     optional Vercel "Protection Bypass for Automation" secret, sent as the
 *                         x-vercel-protection-bypass header so protected previews can be reached
 *
 * stdout carries the MCP protocol: log to stderr only.
 */

import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { unlockZeroKnowledgeVault } from './core/vault';
import { localToday } from './lib';
import { createDwmServer } from './tools';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function fail(message: string): never {
  console.error(`[deep-work-monitor mcp] ${message}`);
  process.exit(1);
}

function loadConfig() {
  const raw = (process.env.DWM_BASE_URL || 'http://localhost:3000').trim().replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    fail('DWM_BASE_URL is not a valid URL.');
  }
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(isLocal && url.protocol === 'http:')) {
    fail('DWM_BASE_URL must use https:// (plain http:// is allowed only for localhost).');
  }

  const token = (process.env.DWM_TOKEN || '').trim();
  if (!/^dwm_pat_[A-Za-z0-9_-]{43}$/.test(token)) {
    fail('DWM_TOKEN is missing or malformed. Create one in Settings -> Connect Claude (MCP).');
  }

  const bypassSecret = (process.env.DWM_BYPASS_SECRET || '').trim();
  if (bypassSecret && !/^[\x21-\x7E]+$/.test(bypassSecret)) {
    fail('DWM_BYPASS_SECRET is malformed: it must be a single printable ASCII token.');
  }

  return {
    baseUrl: url.origin + url.pathname.replace(/\/+$/, ''),
    token,
    passphrase: process.env.DWM_VAULT_PASSPHRASE || '',
    bypassSecret,
  };
}

const config = loadConfig();

// ---------------------------------------------------------------------------
// API client (bearer token, never follows redirects so the token cannot leak)
// ---------------------------------------------------------------------------

async function api<T>(method: string, pathAndQuery: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${config.baseUrl}${pathAndQuery}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.token}`,
        ...(config.bypassSecret ? { 'x-vercel-protection-bypass': config.bypassSecret } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
    });
  } catch {
    throw new Error(`Could not reach Deep Work Monitor at ${config.baseUrl}.`);
  }
  const json = (await res.json().catch(() => null)) as { success?: boolean; data?: T; error?: string } | null;
  if (res.status === 401) {
    throw new Error('Deep Work Monitor rejected the token. It may be revoked or expired: create a new one in Settings.');
  }
  if (!res.ok || !json?.success) {
    throw new Error(`Deep Work Monitor API error ${res.status}: ${json?.error ?? 'unexpected response'}`);
  }
  return json.data as T;
}

// ---------------------------------------------------------------------------
// Vault: unlocked locally, once; a wrong passphrase blocks every tool
// ---------------------------------------------------------------------------

interface VaultInfo {
  isVaultConfigured: boolean;
  vaultSalt: string | null;
  vaultVerifier: string | null;
  vaultMasterKeyEncryptedByPassphrase: string | null;
}

let vaultKey: CryptoKey | null | undefined; // undefined = not unlocked yet; null = account has no vault

async function getVaultKey(): Promise<CryptoKey | null> {
  if (vaultKey !== undefined) return vaultKey;
  const info = await api<VaultInfo>('GET', '/api/vault');
  if (!info.isVaultConfigured) {
    vaultKey = null; // same as the app: no vault, content is stored as typed
    return vaultKey;
  }
  if (!config.passphrase) {
    throw new Error('This account has an encrypted vault: set DWM_VAULT_PASSPHRASE for the MCP server.');
  }
  const result = await unlockZeroKnowledgeVault(config.passphrase, {
    vaultSalt: info.vaultSalt ?? undefined,
    vaultVerifier: info.vaultVerifier ?? undefined,
    vaultMasterKeyEncryptedByPassphrase: info.vaultMasterKeyEncryptedByPassphrase ?? undefined,
  });
  if (!result.success) {
    throw new Error('The vault passphrase (DWM_VAULT_PASSPHRASE) is incorrect. Nothing was read or written.');
  }
  vaultKey = result.masterKey;
  return vaultKey;
}

async function main() {
  const server = createDwmServer({ api, getVaultKey, today: () => localToday() });
  await server.connect(new StdioServerTransport());
}

main().catch((err) => fail((err as Error).message));
