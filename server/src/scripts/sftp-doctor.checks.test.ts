import { describe, expect, it } from 'vitest';

import { describeKeyFileAccess, explainConnectError, hexToSha256Fingerprint, inspectKeyText } from './sftp-doctor.checks';

function openSshKey(cipher: string): string {
  const field = (value: string): Buffer => Buffer.concat([Buffer.from([0, 0, 0, value.length]), Buffer.from(value)]);
  const body = Buffer.concat([Buffer.from('openssh-key-v1\0', 'latin1'), field(cipher), field('none')]);
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${body.toString('base64')}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

describe('inspectKeyText', () => {
  it('accepts an unencrypted OpenSSH key', () => {
    const result = inspectKeyText(openSshKey('none'));
    expect(result).toMatchObject({ format: 'openssh', encrypted: false, problems: [] });
  });

  it('flags a passphrase-protected OpenSSH key', () => {
    const result = inspectKeyText(openSshKey('aes256-ctr'));
    expect(result.encrypted).toBe(true);
    expect(result.problems[0]).toContain('passphrase');
  });

  it('flags a legacy PEM key that is encrypted', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,AA\n\nabc\n-----END RSA PRIVATE KEY-----';
    expect(inspectKeyText(pem).encrypted).toBe(true);
  });

  it('flags a public key, a PuTTY key, CRLF endings and truncation', () => {
    expect(inspectKeyText('ssh-ed25519 AAAA user@host').format).toBe('public-key');
    expect(inspectKeyText('PuTTY-User-Key-File-3: ssh-ed25519').format).toBe('putty-ppk');
    expect(inspectKeyText(openSshKey('none').replace(/\n/g, '\r\n')).problems.join()).toContain('CRLF');
    expect(inspectKeyText('-----BEGIN PRIVATE KEY-----\nabc').problems.join()).toContain('truncated');
  });

  it('reports an empty file', () => {
    expect(inspectKeyText('  \n').format).toBe('empty');
  });
});

describe('describeKeyFileAccess', () => {
  it('warns on group/world access and on an owner mismatch', () => {
    const notes = describeKeyFileAccess({ mode: 0o640, uid: 0, processUid: 1000 });
    expect(notes.join()).toContain('640');
    expect(notes.join()).toContain('uid 0');
  });

  it('is quiet for a 600 key owned by the running user', () => {
    expect(describeKeyFileAccess({ mode: 0o600, uid: 1000, processUid: 1000 })).toEqual([]);
  });
});

describe('explainConnectError', () => {
  const ctx = { host: 'h', port: 22, username: 'u' };

  it.each([
    [{ code: 'ECONNREFUSED' }, 'nothing is listening'],
    [{ code: 'ENOTFOUND' }, 'does not resolve'],
    [{ message: 'All configured authentication methods failed', level: 'client-authentication' }, 'authorized_keys'],
    [{ message: 'Timed out while waiting for handshake' }, 'firewall'],
  ])('maps %j', (error, expected) => {
    expect(explainConnectError(error, ctx)).toContain(expected);
  });
});

describe('hexToSha256Fingerprint', () => {
  it('formats like ssh-keygen without padding', () => {
    expect(hexToSha256Fingerprint('00ff')).toBe('SHA256:AP8');
  });
});
