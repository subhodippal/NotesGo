// Unlock the Secure folder with the phone's own lock (fingerprint, face, pattern or PIN) via WebAuthn.
//
// After one password unlock the user can turn this on. We then register a platform credential
// (the OS shows its normal screen-lock prompt). The vault key is wrapped and kept on this device only:
//   - "prf":  the wrapping key comes from the authenticator's PRF output, so the key can only be rebuilt
//             after the phone's lock check succeeds.
//   - "gate": where PRF isn't available, a non-extractable device key does the wrapping and the phone lock
//             check acts as the gate in front of it.
// The password always keeps working, and signing out removes everything stored here.

const DevLock = (() => {
  const META = 'devlock';
  const enc = new TextEncoder();
  const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
  const PRF_SALT = enc.encode('notesgo-devlock-v1');

  const supported = () => Boolean(window.PublicKeyCredential && navigator.credentials && window.isSecureContext);

  async function available() {
    if (!supported()) return false;
    try {
      return await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    } catch {
      return false;
    }
  }

  const prfOf = (cred) => cred.getClientExtensionResults?.().prf?.results?.first || null;

  async function wrapKeyFrom(bytes) {
    const base = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('notesgo'), info: enc.encode('vault-wrap') },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  }

  async function aesWrap(k, text) {
    const iv = rand(12);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, enc.encode(text));
    return `${toB64(iv)}.${toB64(ct)}`;
  }

  async function aesOpen(k, sealed) {
    const [iv, ct] = sealed.split('.');
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv) }, k, fromB64(ct)));
  }

  const metaKey = (uid) => `${META}:${uid}`;
  const get = (uid) => DB.getMeta(metaKey(uid));
  const enabled = async (uid) => Boolean(await get(uid));
  const remove = (uid) => DB.delete('meta', metaKey(uid));

  /** Turn on (vault must be unlocked). Prompts the phone lock. Returns 'prf' | 'gate'. */
  async function enable(uid, email) {
    const { raw, keyId } = await Vault.exportRaw();
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: rand(32),
        rp: { name: 'NotesGo' },
        user: { id: enc.encode(uid), name: email || uid, displayName: email || 'NotesGo' },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
        timeout: 60000,
        extensions: { prf: { eval: { first: PRF_SALT } } },
      },
    });
    let prfRaw = prfOf(cred);
    if (!prfRaw && cred.getClientExtensionResults?.().prf?.enabled) {
      // Some authenticators only return PRF output on a later assertion.
      const a = await navigator.credentials.get({
        publicKey: {
          challenge: rand(32),
          allowCredentials: [{ type: 'public-key', id: cred.rawId }],
          userVerification: 'required',
          extensions: { prf: { eval: { first: PRF_SALT } } },
        },
      });
      prfRaw = prfOf(a);
    }
    const record = { credId: toB64(cred.rawId), keyId, mode: 'gate' };
    let wrapKey;
    if (prfRaw) {
      record.mode = 'prf';
      wrapKey = await wrapKeyFrom(prfRaw);
    } else {
      wrapKey = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      record.deviceKey = wrapKey; // non-extractable CryptoKey, stored as-is in IndexedDB
    }
    record.wrap = await aesWrap(wrapKey, raw);
    await DB.setMeta(metaKey(uid), record);
    return record.mode;
  }

  /** Ask the phone lock, then rebuild the vault key. Returns { key, keyId } or null if cancelled/failed. */
  async function unlock(uid) {
    const rec = await get(uid);
    if (!rec) return null;
    try {
      const a = await navigator.credentials.get({
        publicKey: {
          challenge: rand(32),
          allowCredentials: [{ type: 'public-key', id: fromB64(rec.credId) }],
          userVerification: 'required',
          timeout: 60000,
          extensions: rec.mode === 'prf' ? { prf: { eval: { first: PRF_SALT } } } : undefined,
        },
      });
      let wrapKey = rec.deviceKey;
      if (rec.mode === 'prf') {
        const out = prfOf(a);
        if (!out) return null;
        wrapKey = await wrapKeyFrom(out);
      }
      return await Vault.importRaw(await aesOpen(wrapKey, rec.wrap), rec.keyId);
    } catch (e) {
      console.warn('device unlock', e);
      return null;
    }
  }

  return { available, enabled, enable, unlock, remove };
})();
