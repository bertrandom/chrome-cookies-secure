const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sqlite3 = require('sqlite3');
const chrome = require('../index');
const { KEYCHAIN_PASSWORD, protectData } = require('./key-stores');
const { createCookiesDb } = require('./sqlite');

const url = 'https://www.example.com/';
const HOST_KEY = '.example.com';

const encryptedRow = (name, encryptedValue) => [HOST_KEY, '/', 0, 0, name, '', encryptedValue];

// macOS "v10": AES-128-CBC, key from the keychain password, SHA-256 of host_key before the value (Chrome 130+)
const encryptMacV10 = (value) => {
  const key = crypto.pbkdf2Sync(KEYCHAIN_PASSWORD, 'saltysalt', 1003, 16, 'sha1');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  const plaintext = Buffer.concat([crypto.createHash('sha256').update(HOST_KEY).digest(), Buffer.from(value)]);
  return Buffer.concat([Buffer.from('v10'), cipher.update(plaintext), cipher.final()]);
};

// Windows "v10" before Chrome 130: AES-256-GCM, key from Local State, no host_key hash
const encryptWindowsV10 = (key, value) => {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  return Buffer.concat([Buffer.from('v10'), nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()]);
};

describe('platform unit tests', function() {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const realHomedir = os.homedir;
  let dir;
  let cookiesPath;

  const setPlatform = (value) => Object.defineProperty(process, 'platform', { ...realPlatform, value });

  beforeEach(function() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-cookies-secure-'));
    cookiesPath = path.join(dir, 'Cookies');
  });

  afterEach(function() {
    Object.defineProperty(process, 'platform', realPlatform);
    os.homedir = realHomedir;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('decrypts macOS v10 cookies with the keychain password', async () => {
    await createCookiesDb(cookiesPath, [encryptedRow('mac', encryptMacV10('mac-value'))]);
    setPlatform('darwin');

    assert.deepStrictEqual(await chrome.getCookiesPromised(url, 'object', cookiesPath), { mac: 'mac-value' });
  });

  it('decrypts Windows v10 cookies with the key from Local State', async () => {
    const key = crypto.randomBytes(32);
    const userDataDir = path.join(dir, 'AppData', 'Local', 'Google', 'Chrome', 'User Data');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(userDataDir, 'Local State'),
      JSON.stringify({
        os_crypt: { encrypted_key: Buffer.concat([Buffer.from('DPAPI'), protectData(key)]).toString('base64') },
      }),
    );
    await createCookiesDb(cookiesPath, [encryptedRow('win', encryptWindowsV10(key, 'win-value'))]);
    os.homedir = () => dir;
    setPlatform('win32');

    assert.deepStrictEqual(await chrome.getCookiesPromised(url, 'object', cookiesPath), { win: 'win-value' });
  });

  it('decrypts Windows cookies stored as plain DPAPI blobs (before Chrome 80)', async () => {
    await createCookiesDb(cookiesPath, [encryptedRow('dpapi', protectData(Buffer.from('dpapi-value')))]);
    setPlatform('win32');

    assert.deepStrictEqual(await chrome.getCookiesPromised(url, 'object', cookiesPath), { dpapi: 'dpapi-value' });
  });

  it('reads cookies that are still in the write-ahead log', async () => {
    await createCookiesDb(cookiesPath, [[HOST_KEY, '/', 0, 0, 'main', 'm1', null]]);
    const writer = new sqlite3.Database(cookiesPath);
    const finish = (method, ...args) =>
      new Promise((resolve, reject) => writer[method](...args, (err) => (err ? reject(err) : resolve())));

    try {
      // The open writer keeps the new row in Cookies-wal, as a running browser would
      await finish(
        'exec',
        `PRAGMA journal_mode=WAL; INSERT INTO cookies SELECT host_key, path, is_secure, expires_utc, 'logged', 'l1',
          encrypted_value, creation_utc + 1, is_httponly, has_expires, is_persistent FROM cookies`,
      );
      assert.ok(fs.statSync(`${cookiesPath}-wal`).size > 0);

      const cookies = await chrome.getCookiesPromised(url, 'object', cookiesPath);
      assert.deepStrictEqual(cookies, { main: 'm1', logged: 'l1' });
    } finally {
      await finish('close');
    }
  });
});
