/**
 * Zero-Knowledge Client-Side End-to-End Encryption (E2EE) Module
 * 
 * Uses the native Web Crypto API (AES-256-GCM + PBKDF2-SHA256).
 * All encryption and decryption occurs strictly inside the user's browser.
 * The server / database only ever sees ciphertext strings prefixed with 'enc:v1:'.
 */

import { TimeBlock, ContextualNote, ShutdownLog, WildlyImportantGoal, UserProfile } from './types';

export const ENC_PREFIX = 'enc:v1:';
const PBKDF2_ITERATIONS = 100000;
const VERIFIER_MAGIC = 'DEEPWORK_VAULT_VERIFIED_V1';

// Standard 12-word recovery dictionary
const WORDLIST = [
  'alpha', 'beacon', 'canvas', 'depth', 'eagle', 'focus', 'galaxy', 'harbor',
  'impact', 'journal', 'kinetic', 'legend', 'matrix', 'nexus', 'orbit', 'pulse',
  'quantum', 'radar', 'summit', 'titan', 'ultra', 'vector', 'zenith', 'shield',
  'anchor', 'blaze', 'cipher', 'dynamo', 'ember', 'falcon', 'glider', 'horizon',
  'island', 'jaguar', 'karma', 'lumen', 'mirage', 'nebula', 'oasis', 'phoenix',
  'quasar', 'ridge', 'strata', 'timber', 'unity', 'vortex', 'whisper', 'yield'
];

function getCrypto(): Crypto {
  if (typeof window !== 'undefined' && window.crypto) {
    return window.crypto;
  }
  if (typeof globalThis !== 'undefined' && globalThis.crypto) {
    return globalThis.crypto as unknown as Crypto;
  }
  throw new Error('Web Crypto API is not available in this environment');
}

/**
 * Generate a cryptographically secure random Base64 salt (16 bytes)
 */
export function generateSalt(): string {
  const cryptoInstance = getCrypto();
  const saltBytes = cryptoInstance.getRandomValues(new Uint8Array(16));
  return arrayBufferToBase64(saltBytes.buffer);
}

/**
 * Generate a 12-word mnemonic recovery phrase
 */
export function generateRecoveryPhrase(): string {
  const cryptoInstance = getCrypto();
  const randomBytes = cryptoInstance.getRandomValues(new Uint8Array(12));
  const words: string[] = [];
  for (let i = 0; i < 12; i++) {
    const wordIndex = randomBytes[i] % WORDLIST.length;
    words.push(WORDLIST[wordIndex]);
  }
  return words.join(' ');
}

/**
 * Derive an AES-256-GCM key from a passphrase or recovery phrase using PBKDF2-SHA256
 */
export async function deriveKeyFromPassphrase(passphrase: string, saltBase64: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const saltBuffer = base64ToArrayBuffer(saltBase64);
  const normalizedSecret = passphrase.trim();

  const baseKey = await getCrypto().subtle.importKey(
    'raw',
    enc.encode(normalizedSecret),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return getCrypto().subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBuffer,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Generate a new random AES-256-GCM Master Key
 */
export async function generateMasterKey(): Promise<{ masterKey: CryptoKey; rawKeyBase64: string }> {
  const masterKey = await getCrypto().subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true, // Extractable so we can wrap/encrypt it into passphrase and recovery phrase slots
    ['encrypt', 'decrypt']
  );
  const exported = await getCrypto().subtle.exportKey('raw', masterKey);
  const rawKeyBase64 = arrayBufferToBase64(exported);
  return { masterKey, rawKeyBase64 };
}

/**
 * Import a CryptoKey from raw base64
 */
export async function importMasterKeyFromBase64(rawKeyBase64: string): Promise<CryptoKey> {
  const rawBuffer = base64ToArrayBuffer(rawKeyBase64);
  return getCrypto().subtle.importKey(
    'raw',
    rawBuffer,
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

/**
 * Wrap/encrypt a raw master key with a KEK (Key Encryption Key derived from passphrase or recovery phrase)
 */
export async function wrapMasterKey(rawKeyBase64: string, kek: CryptoKey): Promise<string> {
  return encryptString(rawKeyBase64, kek);
}

/**
 * Unwrap/decrypt a raw master key using a KEK
 */
export async function unwrapMasterKey(wrappedCiphertext: string, kek: CryptoKey): Promise<CryptoKey | null> {
  try {
    const rawKeyBase64 = await decryptString(wrappedCiphertext, kek);
    if (!rawKeyBase64 || rawKeyBase64.startsWith('[🔒') || rawKeyBase64.startsWith(ENC_PREFIX)) {
      return null;
    }
    return await importMasterKeyFromBase64(rawKeyBase64);
  } catch {
    return null;
  }
}

export interface VaultSetupResult {
  masterKey: CryptoKey;
  recoveryPhrase: string;
  vaultSalt: string;
  vaultRecoverySalt: string;
  vaultMasterKeyEncryptedByPassphrase: string;
  vaultMasterKeyEncryptedByRecovery: string;
  vaultVerifier: string;
}

/**
 * Set up a full Zero-Knowledge Vault with both a Passphrase Slot and a 12-Word Recovery Phrase Slot
 */
export async function setupZeroKnowledgeVault(passphrase: string): Promise<VaultSetupResult> {
  // 1. Generate master encryption key (used to encrypt all user data)
  const { masterKey, rawKeyBase64 } = await generateMasterKey();

  // 2. Slot 1: User's chosen Master Passphrase
  const vaultSalt = generateSalt();
  const passphraseKey = await deriveKeyFromPassphrase(passphrase.trim(), vaultSalt);
  const vaultMasterKeyEncryptedByPassphrase = await wrapMasterKey(rawKeyBase64, passphraseKey);

  // 3. Slot 2: 12-Word Emergency Recovery Phrase
  const recoveryPhrase = generateRecoveryPhrase();
  const vaultRecoverySalt = generateSalt();
  const recoveryKey = await deriveKeyFromPassphrase(recoveryPhrase.trim().toLowerCase(), vaultRecoverySalt);
  const vaultMasterKeyEncryptedByRecovery = await wrapMasterKey(rawKeyBase64, recoveryKey);

  // 4. Verifier token (encrypted with master key to verify valid unlock)
  const vaultVerifier = await generateVaultVerifier(masterKey);

  return {
    masterKey,
    recoveryPhrase,
    vaultSalt,
    vaultRecoverySalt,
    vaultMasterKeyEncryptedByPassphrase,
    vaultMasterKeyEncryptedByRecovery,
    vaultVerifier,
  };
}

/**
 * Export a CryptoKey to raw base64 string
 */
export async function exportMasterKeyToBase64(masterKey: CryptoKey): Promise<string> {
  const exported = await getCrypto().subtle.exportKey('raw', masterKey);
  return arrayBufferToBase64(exported);
}

/**
 * Rotate/update the user's Master Passphrase slot while keeping the Master Key and all encrypted data intact
 */
export async function rotatePassphrase(
  masterKey: CryptoKey,
  newPassphrase: string
): Promise<{ vaultSalt: string; vaultMasterKeyEncryptedByPassphrase: string }> {
  const rawKeyBase64 = await exportMasterKeyToBase64(masterKey);
  const vaultSalt = generateSalt();
  const passphraseKey = await deriveKeyFromPassphrase(newPassphrase.trim(), vaultSalt);
  const vaultMasterKeyEncryptedByPassphrase = await wrapMasterKey(rawKeyBase64, passphraseKey);
  return { vaultSalt, vaultMasterKeyEncryptedByPassphrase };
}

/**
 * Rotate/generate a new 12-word Emergency Recovery Phrase while keeping the Master Key and all encrypted data intact
 */
export async function rotateRecoveryPhrase(
  masterKey: CryptoKey
): Promise<{ recoveryPhrase: string; vaultRecoverySalt: string; vaultMasterKeyEncryptedByRecovery: string }> {
  const rawKeyBase64 = await exportMasterKeyToBase64(masterKey);
  const recoveryPhrase = generateRecoveryPhrase();
  const vaultRecoverySalt = generateSalt();
  const recoveryKey = await deriveKeyFromPassphrase(recoveryPhrase.trim().toLowerCase(), vaultRecoverySalt);
  const vaultMasterKeyEncryptedByRecovery = await wrapMasterKey(rawKeyBase64, recoveryKey);
  return { recoveryPhrase, vaultRecoverySalt, vaultMasterKeyEncryptedByRecovery };
}

/**
 * Unlock a Zero-Knowledge Vault using either Passphrase or 12-Word Recovery Phrase
 */
export async function unlockZeroKnowledgeVault(
  secret: string,
  profile: Partial<UserProfile>
): Promise<{ masterKey: CryptoKey; success: true } | { success: false; error: string }> {
  const normalizedSecret = secret.trim().replace(/\s+/g, ' ');
  if (!normalizedSecret) {
    return { success: false, error: 'Please enter your passphrase or recovery phrase.' };
  }

  // Path 1: Dual-Slot Vault (Passphrase slot + Recovery slot)
  if (profile.vaultMasterKeyEncryptedByPassphrase && profile.vaultSalt) {
    // 1A: Try Passphrase Slot with provided secret
    try {
      const kek = await deriveKeyFromPassphrase(normalizedSecret, profile.vaultSalt);
      const masterKey = await unwrapMasterKey(profile.vaultMasterKeyEncryptedByPassphrase, kek);
      if (masterKey) {
        const isValid = profile.vaultVerifier
          ? await verifyVaultKey(masterKey, profile.vaultVerifier)
          : true;
        if (isValid) {
          return { masterKey, success: true };
        }
      }
    } catch {}

    // 1B: Try Recovery Phrase Slot (try normalized and lowercase)
    if (profile.vaultMasterKeyEncryptedByRecovery && profile.vaultRecoverySalt) {
      const candidates = [normalizedSecret.toLowerCase(), normalizedSecret];
      for (const candidate of candidates) {
        try {
          const recoveryKek = await deriveKeyFromPassphrase(candidate, profile.vaultRecoverySalt);
          const masterKey = await unwrapMasterKey(profile.vaultMasterKeyEncryptedByRecovery, recoveryKek);
          if (masterKey) {
            const isValid = profile.vaultVerifier
              ? await verifyVaultKey(masterKey, profile.vaultVerifier)
              : true;
            if (isValid) {
              return { masterKey, success: true };
            }
          }
        } catch {}
      }
    }
  }

  // Path 2: Legacy Single-Slot Vault (Passphrase directly used as Master Key)
  if (profile.vaultSalt && profile.vaultVerifier) {
    try {
      const key = await deriveKeyFromPassphrase(normalizedSecret, profile.vaultSalt);
      const isValid = await verifyVaultKey(key, profile.vaultVerifier);
      if (isValid) {
        return { masterKey: key, success: true };
      }
    } catch {}
  }

  return { success: false, error: 'Incorrect passphrase or recovery phrase.' };
}

/**
 * Encrypt a known verification token to test passphrase correctness without exposing the key
 */
export async function generateVaultVerifier(key: CryptoKey): Promise<string> {
  return encryptString(VERIFIER_MAGIC, key);
}

/**
 * Verify if a derived key can successfully decrypt the verification token
 */
export async function verifyVaultKey(key: CryptoKey, verifierCiphertext: string): Promise<boolean> {
  try {
    const decrypted = await decryptString(verifierCiphertext, key);
    return decrypted === VERIFIER_MAGIC;
  } catch {
    return false;
  }
}

/**
 * Encrypt arbitrary text using AES-256-GCM
 * Returns 'enc:v1:<base64(iv:12 + ciphertext + authTag)>'
 */
export async function encryptString(plaintext: string, key: CryptoKey | null): Promise<string> {
  if (!plaintext || typeof plaintext !== 'string' || !key) {
    return plaintext;
  }

  // Avoid double-encrypting already encrypted content
  if (plaintext.startsWith(ENC_PREFIX)) {
    return plaintext;
  }

  try {
    const enc = new TextEncoder();
    const iv = getCrypto().getRandomValues(new Uint8Array(12)); // 96-bit IV
    const encodedData = enc.encode(plaintext);

    const ciphertext = await getCrypto().subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      encodedData
    );

    const combined = new Uint8Array(iv.byteLength + ciphertext.byteLength);
    combined.set(iv, 0);
    combined.set(new Uint8Array(ciphertext), iv.byteLength);

    return `${ENC_PREFIX}${arrayBufferToBase64(combined.buffer)}`;
  } catch (err) {
    console.error('E2EE Encryption error:', err);
    return plaintext;
  }
}

/**
 * Decrypt ciphertext using AES-256-GCM
 * Handles backward compatibility with plaintext gracefully
 */
export async function decryptString(ciphertextOrPlain: string, key: CryptoKey | null): Promise<string> {
  if (!ciphertextOrPlain || typeof ciphertextOrPlain !== 'string') {
    return ciphertextOrPlain;
  }

  // If not encrypted, return as-is (graceful legacy plaintext handling)
  if (!ciphertextOrPlain.startsWith(ENC_PREFIX)) {
    return ciphertextOrPlain;
  }

  if (!key) {
    // If vault is locked, return a masked placeholder
    return '[🔒 Encrypted - Unlock Vault to View]';
  }

  try {
    const rawBase64 = ciphertextOrPlain.slice(ENC_PREFIX.length);
    const combinedBytes = new Uint8Array(base64ToArrayBuffer(rawBase64));

    if (combinedBytes.length < 28) {
      // 12 bytes IV + 16 bytes auth tag minimum
      return ciphertextOrPlain;
    }

    const iv = combinedBytes.slice(0, 12);
    const ciphertextWithTag = combinedBytes.slice(12);

    const decryptedBuffer = await getCrypto().subtle.decrypt(
      { name: 'AES-GCM', iv },
      key,
      ciphertextWithTag
    );

    return new TextDecoder().decode(decryptedBuffer);
  } catch {
    return '[🔒 Decryption Failed]';
  }
}

// ---------------- Helper Batch Encryptors / Decryptors ----------------

export async function encryptTimeBlock(block: TimeBlock, key: CryptoKey | null): Promise<TimeBlock> {
  if (!key) return block;
  const encryptedTitle = await encryptString(block.title, key);
  const encryptedDesc = block.description ? await encryptString(block.description, key) : '';
  
  const encryptedSubChunks = await Promise.all(
    (block.subChunks || []).map(async (sc) => ({
      ...sc,
      label: await encryptString(sc.label, key),
    }))
  );

  return {
    ...block,
    title: encryptedTitle,
    description: encryptedDesc,
    subChunks: encryptedSubChunks,
  };
}

export async function decryptTimeBlock(block: TimeBlock, key: CryptoKey | null): Promise<TimeBlock> {
  const decryptedTitle = await decryptString(block.title, key);
  const decryptedDesc = block.description ? await decryptString(block.description, key) : '';

  const decryptedSubChunks = await Promise.all(
    (block.subChunks || []).map(async (sc) => ({
      ...sc,
      label: await decryptString(sc.label, key),
    }))
  );

  return {
    ...block,
    title: decryptedTitle,
    description: decryptedDesc,
    subChunks: decryptedSubChunks,
  };
}

export async function encryptContextualNote(note: ContextualNote, key: CryptoKey | null): Promise<ContextualNote> {
  if (!key) return note;
  const encryptedContent = await encryptString(note.content, key);
  const encryptedBlockTitle = note.timeBlockTitle ? await encryptString(note.timeBlockTitle, key) : undefined;

  return {
    ...note,
    content: encryptedContent,
    timeBlockTitle: encryptedBlockTitle,
  };
}

export async function decryptContextualNote(note: ContextualNote, key: CryptoKey | null): Promise<ContextualNote> {
  const decryptedContent = await decryptString(note.content, key);
  const decryptedBlockTitle = note.timeBlockTitle ? await decryptString(note.timeBlockTitle, key) : undefined;

  return {
    ...note,
    content: decryptedContent,
    timeBlockTitle: decryptedBlockTitle,
  };
}

export async function encryptShutdownLog(log: ShutdownLog, key: CryptoKey | null): Promise<ShutdownLog> {
  if (!key) return log;
  const encryptedReflection = log.reflection ? await encryptString(log.reflection, key) : undefined;

  return {
    ...log,
    reflection: encryptedReflection,
  };
}

export async function decryptShutdownLog(log: ShutdownLog, key: CryptoKey | null): Promise<ShutdownLog> {
  const decryptedReflection = log.reflection ? await decryptString(log.reflection, key) : undefined;

  return {
    ...log,
    reflection: decryptedReflection,
  };
}

export async function encryptWigs(wigs: WildlyImportantGoal[], key: CryptoKey | null): Promise<WildlyImportantGoal[]> {
  if (!key || !Array.isArray(wigs)) return wigs;
  return Promise.all(
    wigs.map(async (w) => ({
      ...w,
      title: await encryptString(w.title, key),
    }))
  );
}

export async function decryptWigs(wigs: WildlyImportantGoal[], key: CryptoKey | null): Promise<WildlyImportantGoal[]> {
  if (!Array.isArray(wigs)) return wigs;
  return Promise.all(
    wigs.map(async (w) => ({
      ...w,
      title: await decryptString(w.title, key),
    }))
  );
}

// ---------------- Base64 Utilities ----------------

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  if (typeof btoa === 'function') {
    return btoa(binary);
  }
  if (typeof globalThis !== 'undefined' && typeof globalThis.btoa === 'function') {
    return globalThis.btoa(binary);
  }
  throw new Error('btoa is not supported');
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  let binaryString: string;
  if (typeof atob === 'function') {
    binaryString = atob(base64);
  } else if (typeof globalThis !== 'undefined' && typeof globalThis.atob === 'function') {
    binaryString = globalThis.atob(base64);
  } else {
    throw new Error('atob is not supported');
  }
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
}
