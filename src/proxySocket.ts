/**
 * @license
 * Copyright 2025 Contributors
 * SPDX-License-Identifier: Apache-2.0
 */

import * as net from 'node:net';
import * as tls from 'node:tls';

export type TlsConnectOptions = {
  host: string;
  port: number;
  proxyUrl?: string;
  timeoutMs?: number;
  rejectUnauthorized?: boolean;
};

const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;

function decodeProxyCredential(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function withConnectTimeout<T extends net.Socket>(socket: T, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.off('error', onError);
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    socket.once('error', onError);
    const eventName = socket instanceof tls.TLSSocket ? 'secureConnect' : 'connect';
    socket.once(eventName, () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    });
  });
}

function readSocketChunk(socket: net.Socket, timeoutMs: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Proxy handshake timed out'));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(chunk);
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Proxy closed connection during handshake'));
    };

    socket.once('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

async function openHttpConnectTunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number
): Promise<net.Socket> {
  const proxyPort = proxy.port ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80;
  const rawSocket =
    proxy.protocol === 'https:'
      ? await withConnectTimeout(
          tls.connect({ host: proxy.hostname, port: proxyPort, servername: proxy.hostname }),
          timeoutMs,
          'HTTPS proxy connection'
        )
      : await withConnectTimeout(
          net.connect({ host: proxy.hostname, port: proxyPort }),
          timeoutMs,
          'HTTP proxy connection'
        );

  try {
    const authHeader = proxy.username
      ? `Proxy-Authorization: Basic ${Buffer.from(
          `${decodeProxyCredential(proxy.username)}:${decodeProxyCredential(proxy.password)}`
        ).toString('base64')}\r\n`
      : '';
    const request =
      `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\n` +
      `Host: ${targetHost}:${targetPort}\r\n` +
      authHeader +
      `Proxy-Connection: Keep-Alive\r\n\r\n`;
    rawSocket.write(request);

    let buffer = Buffer.alloc(0);
    while (!buffer.includes('\r\n\r\n')) {
      const chunk = await readSocketChunk(rawSocket, timeoutMs);
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 32 * 1024) {
        throw new Error('HTTP proxy CONNECT response header too large');
      }
    }

    const headerEnd = buffer.indexOf('\r\n\r\n');
    const headerText = buffer.subarray(0, headerEnd).toString('latin1');
    const firstLine = headerText.split('\r\n')[0] ?? '';
    const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(firstLine);
    const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
    if (statusCode !== 200) {
      throw new Error(`HTTP proxy CONNECT rejected with status ${statusCode || firstLine}`);
    }

    const leftover = buffer.subarray(headerEnd + 4);
    if (leftover.length > 0) {
      rawSocket.unshift(leftover);
    }
    return rawSocket;
  } catch (error) {
    rawSocket.destroy();
    throw error;
  }
}

async function readExactBytes(
  socket: net.Socket,
  count: number,
  initial: Buffer,
  timeoutMs: number
): Promise<{ data: Buffer; rest: Buffer }> {
  let buffer = initial;
  while (buffer.length < count) {
    const chunk = await readSocketChunk(socket, timeoutMs);
    buffer = Buffer.concat([buffer, chunk]);
  }
  return {
    data: buffer.subarray(0, count),
    rest: buffer.subarray(count),
  };
}

async function openSocks5Tunnel(
  proxy: URL,
  targetHost: string,
  targetPort: number,
  timeoutMs: number
): Promise<net.Socket> {
  const proxyPort = proxy.port ? Number(proxy.port) : 1080;
  const rawSocket = await withConnectTimeout(
    net.connect({ host: proxy.hostname, port: proxyPort }),
    timeoutMs,
    'SOCKS5 proxy connection'
  );

  try {
    const hasAuth = Boolean(proxy.username);
    rawSocket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));

    let pending: Buffer = Buffer.alloc(0);
    const methodReply = await readExactBytes(rawSocket, 2, pending, timeoutMs);
    pending = methodReply.rest;
    if (methodReply.data[0] !== 0x05) {
      throw new Error('Invalid SOCKS5 proxy version');
    }
    const chosenMethod = methodReply.data[1];
    if (chosenMethod === 0x02) {
      const userBuf = Buffer.from(decodeProxyCredential(proxy.username), 'utf8');
      const passBuf = Buffer.from(decodeProxyCredential(proxy.password), 'utf8');
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error('SOCKS5 credentials exceed 255 bytes');
      }
      rawSocket.write(
        Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf])
      );
      const authReply = await readExactBytes(rawSocket, 2, pending, timeoutMs);
      pending = authReply.rest;
      if (authReply.data[1] !== 0x00) {
        throw new Error('SOCKS5 proxy authentication failed');
      }
    } else if (chosenMethod !== 0x00) {
      throw new Error('SOCKS5 proxy rejected authentication methods');
    }

    const hostBuf = Buffer.from(targetHost, 'utf8');
    if (hostBuf.length > 255) {
      throw new Error('Target hostname too long for SOCKS5');
    }
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    rawSocket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));

    const headReply = await readExactBytes(rawSocket, 4, pending, timeoutMs);
    pending = headReply.rest;
    if (headReply.data[0] !== 0x05 || headReply.data[1] !== 0x00) {
      throw new Error(`SOCKS5 proxy connect failed (code ${headReply.data[1]})`);
    }

    const atyp = headReply.data[3];
    if (atyp === 0x01) {
      const rest = await readExactBytes(rawSocket, 4 + 2, pending, timeoutMs);
      pending = rest.rest;
    } else if (atyp === 0x04) {
      const rest = await readExactBytes(rawSocket, 16 + 2, pending, timeoutMs);
      pending = rest.rest;
    } else if (atyp === 0x03) {
      const lenReply = await readExactBytes(rawSocket, 1, pending, timeoutMs);
      const addrLen = lenReply.data[0];
      const rest = await readExactBytes(rawSocket, addrLen + 2, lenReply.rest, timeoutMs);
      pending = rest.rest;
    } else {
      throw new Error(`Unsupported SOCKS5 address type ${atyp}`);
    }

    if (pending.length > 0) {
      rawSocket.unshift(pending);
    }
    return rawSocket;
  } catch (error) {
    rawSocket.destroy();
    throw error;
  }
}

/**
 * Opens a TLS socket to `host:port`, tunneling through an HTTP(S) CONNECT or SOCKS5
 * proxy when `proxyUrl` is provided. Used by IMAPS (993) and SMTPS (465) so personal
 * Gmail works seamlessly behind China local proxies while 163 Mail connects directly.
 */
export async function connectTlsSocket(options: TlsConnectOptions): Promise<tls.TLSSocket> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const rejectUnauthorized = options.rejectUnauthorized ?? true;

  if (!options.proxyUrl) {
    return withConnectTimeout(
      tls.connect({
        host: options.host,
        port: options.port,
        servername: options.host,
        rejectUnauthorized,
      }),
      timeoutMs,
      `TLS connection to ${options.host}:${options.port}`
    );
  }

  const parsedProxy = new URL(options.proxyUrl);
  const protocol = parsedProxy.protocol.toLowerCase();
  const tunneledSocket =
    protocol === 'socks5:' || protocol === 'socks5h:' || protocol === 'socks:'
      ? await openSocks5Tunnel(parsedProxy, options.host, options.port, timeoutMs)
      : protocol === 'http:' || protocol === 'https:'
        ? await openHttpConnectTunnel(parsedProxy, options.host, options.port, timeoutMs)
        : undefined;

  if (!tunneledSocket) {
    throw new Error(`Unsupported proxy protocol: ${parsedProxy.protocol}`);
  }

  try {
    return await withConnectTimeout(
      tls.connect({
        socket: tunneledSocket,
        servername: options.host,
        rejectUnauthorized,
      }),
      timeoutMs,
      `TLS handshake over proxy to ${options.host}:${options.port}`
    );
  } catch (error) {
    tunneledSocket.destroy();
    throw error;
  }
}

/**
 * Upgrade an existing plain TCP socket to TLS (used for SMTP STARTTLS on port 587).
 */
export async function upgradeSocketToTls(
  socket: net.Socket,
  host: string,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  rejectUnauthorized = true
): Promise<tls.TLSSocket> {
  return withConnectTimeout(
    tls.connect({
      socket,
      servername: host,
      rejectUnauthorized,
    }),
    timeoutMs,
    `STARTTLS handshake to ${host}`
  );
}
