export interface KeyInspection {
  format: string;
  encrypted: boolean | null;
  problems: string[];
}

const OPENSSH_MAGIC = 'openssh-key-v1\0';

export function inspectKeyText(text: string): KeyInspection {
  const problems: string[] = [];
  const trimmed = text.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return { format: 'empty', encrypted: null, problems: ['the key file is empty'] };
  if (trimmed.includes('\r')) problems.push('the key has Windows (CRLF) line endings; convert it with `dos2unix` or `tr -d "\\r"`');

  if (trimmed.startsWith('PuTTY-User-Key-File')) {
    problems.push('this is a PuTTY .ppk key; convert it with `puttygen key.ppk -O private-openssh -o id_key`');
    return { format: 'putty-ppk', encrypted: null, problems };
  }
  if (/^(ssh-(rsa|ed25519|dss)|ecdsa-sha2-\S+) /.test(trimmed) || trimmed.includes('BEGIN PUBLIC KEY') || trimmed.includes('BEGIN SSH2 PUBLIC KEY')) {
    problems.push('this looks like a PUBLIC key; privateKeyFile must point at the private key (the one without .pub)');
    return { format: 'public-key', encrypted: null, problems };
  }
  if (trimmed.includes('BEGIN CERTIFICATE')) {
    problems.push('this is an X.509 certificate, not an SSH private key');
    return { format: 'certificate', encrypted: null, problems };
  }

  const header = /-----BEGIN ([A-Z0-9 ]+)-----/.exec(trimmed);
  if (!header) {
    problems.push('no "-----BEGIN ... PRIVATE KEY-----" header found; the file is not a PEM or OpenSSH private key');
    return { format: 'unknown', encrypted: null, problems };
  }
  if (!trimmed.includes(`-----END ${header[1]}-----`)) problems.push(`the "-----END ${header[1]}-----" footer is missing; the key may be truncated`);

  const label = header[1];
  if (label === 'OPENSSH PRIVATE KEY') {
    const encrypted = isOpenSshEncrypted(trimmed);
    if (encrypted)
      problems.push('the key is passphrase-protected; BookOrbit has no passphrase setting, so remove it with `ssh-keygen -p -f <key> -N ""`');
    return { format: 'openssh', encrypted, problems };
  }
  if (label === 'ENCRYPTED PRIVATE KEY') {
    problems.push('the key is passphrase-protected (PKCS#8); BookOrbit has no passphrase setting, so use an unencrypted key');
    return { format: 'pkcs8-encrypted', encrypted: true, problems };
  }
  if (label === 'PRIVATE KEY') return { format: 'pkcs8', encrypted: false, problems };
  if (/^(RSA|EC|DSA) PRIVATE KEY$/.test(label)) {
    const encrypted = /Proc-Type:\s*4,ENCRYPTED/.test(trimmed);
    if (encrypted)
      problems.push('the key is passphrase-protected (PEM); BookOrbit has no passphrase setting, so remove it with `ssh-keygen -p -f <key> -N ""`');
    return { format: `pem-${label.split(' ')[0].toLowerCase()}`, encrypted, problems };
  }
  problems.push(`unsupported key type "${label}"`);
  return { format: label.toLowerCase(), encrypted: null, problems };
}

function isOpenSshEncrypted(text: string): boolean | null {
  const body = text.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  const buffer = Buffer.from(body, 'base64');
  if (buffer.subarray(0, OPENSSH_MAGIC.length).toString('latin1') !== OPENSSH_MAGIC) return null;
  const offset = OPENSSH_MAGIC.length;
  if (buffer.length < offset + 4) return null;
  const length = buffer.readUInt32BE(offset);
  const cipher = buffer.subarray(offset + 4, offset + 4 + length).toString('latin1');
  return cipher !== 'none';
}

export interface KeyFileMode {
  mode: number;
  uid: number;
  processUid: number | null;
}

export function describeKeyFileAccess(info: KeyFileMode): string[] {
  const notes: string[] = [];
  const bits = info.mode & 0o777;
  const octal = bits.toString(8).padStart(3, '0');
  if (bits & 0o077) notes.push(`mode is ${octal}; OpenSSH would reject a key readable by group/others, use \`chmod 600\``);
  if (info.processUid !== null && info.processUid !== 0 && info.uid !== info.processUid) {
    const canRead = info.uid !== info.processUid && (bits & 0o004) !== 0;
    notes.push(
      canRead
        ? `owned by uid ${info.uid} but BookOrbit runs as uid ${info.processUid}; it is only readable through the world-read bit`
        : `owned by uid ${info.uid} but BookOrbit runs as uid ${info.processUid}; it cannot read the key unless group permissions allow it`,
    );
  }
  return notes;
}

export function hexToSha256Fingerprint(hexHash: string): string {
  return `SHA256:${Buffer.from(hexHash, 'hex').toString('base64').replace(/=+$/, '')}`;
}

interface ErrorLike {
  message?: string;
  code?: string;
  level?: string;
}

export function explainConnectError(error: unknown, ctx: { host: string; port: number; username: string }): string {
  const err = (error ?? {}) as ErrorLike;
  const message = err.message ?? String(error);
  const code = err.code ?? '';
  const haystack = `${code} ${err.level ?? ''} ${message}`;

  if (code === 'ENOTFOUND' || /getaddrinfo/.test(message))
    return `the host "${ctx.host}" does not resolve; check for typos and that DNS (or the container's network) can reach it`;
  if (code === 'ECONNREFUSED') return `nothing is listening on ${ctx.host}:${ctx.port}; check the port and that sshd/SFTP is running`;
  if (code === 'ETIMEDOUT' || /Timed out while waiting for handshake|Handshake timed out/i.test(haystack)) {
    return `no answer from ${ctx.host}:${ctx.port}; a firewall or security group is likely dropping the connection, or the host is unreachable from here`;
  }
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return `no route to ${ctx.host}; check VPN/network access from where BookOrbit runs`;
  if (code === 'ECONNRESET' || /Connection lost before handshake|ECONNRESET/.test(haystack)) {
    return 'the server closed the connection during the handshake; check fail2ban/IP bans, MaxStartups, or that this is really an SSH port';
  }
  if (/Cannot parse privateKey|Unsupported key format|Invalid key/i.test(haystack)) {
    return 'the private key could not be parsed; see the key checks above (format, passphrase, line endings, truncation)';
  }
  if (/passphrase|encrypted/i.test(haystack)) return 'the private key is passphrase-protected, which BookOrbit cannot supply';
  if (/All configured authentication methods failed|client-authentication/.test(haystack)) {
    return `the server rejected the key for user "${ctx.username}"; check the matching public key is in that user's authorized_keys (with correct permissions on ~/.ssh), the username, and any AllowUsers/chroot rules in sshd_config. Try \`ssh -i <key> -v ${ctx.username}@${ctx.host} -p ${ctx.port}\` for the server's reason`;
  }
  if (/no matching (key exchange|host key|cipher|mac)/i.test(haystack) || /Handshake failed/i.test(haystack)) {
    return 'no shared SSH algorithms with the server; it may only offer legacy algorithms (old OpenSSH/Dropbear) or have them disabled';
  }
  if (/Received disconnect|Too many authentication failures/i.test(haystack))
    return 'the server disconnected us; check for IP bans or too many failed attempts';
  return 'unrecognised failure; re-run with --debug for the full SSH protocol trace';
}

export function explainSftpError(error: unknown, remotePath: string): string {
  const err = (error ?? {}) as ErrorLike;
  const haystack = `${err.code ?? ''} ${err.message ?? String(error)}`;
  if (/No such file|ENOENT|2:/.test(haystack)) {
    return `"${remotePath}" does not exist for the SFTP user; remember a chrooted user sees paths relative to its chroot, so sftpRoot is usually shorter than the real path`;
  }
  if (/Permission denied|EACCES|3:/.test(haystack))
    return `the SFTP user is not allowed to read "${remotePath}"; check ownership and permissions on it and each parent directory`;
  if (/subsystem/i.test(haystack))
    return 'the server refused the sftp subsystem; check that sshd has "Subsystem sftp" enabled and the user is not restricted to a shell-less command';
  return 'unrecognised SFTP error';
}
