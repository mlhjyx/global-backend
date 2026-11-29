import { EventEmitter } from 'node:events';
import type { IncomingHttpHeaders, IncomingMessage, RequestOptions } from 'node:http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

class FakeSocket extends EventEmitter {
  destroyed = false;
  destroyCalls = 0;

  destroy(): this {
    this.destroyed = true;
    this.destroyCalls += 1;
    return this;
  }
}

class FakeResponse extends EventEmitter {
  statusCode: number;
  headers: IncomingHttpHeaders;
  destroyed = false;
  destroyCalls = 0;
  emitErrorOnDestroy?: Error;

  constructor(statusCode = 200, headers: IncomingHttpHeaders = {}) {
    super();
    this.statusCode = statusCode;
    this.headers = headers;
  }

  destroy(err?: Error): this {
    this.destroyed = true;
    this.destroyCalls += 1;
    const toEmit = err ?? this.emitErrorOnDestroy;
    if (toEmit) {
      this.emit('error', toEmit);
    }
    return this;
  }
}

class FakeClientRequest extends EventEmitter {
  destroyed = false;
  destroyCalls = 0;
  destroyArgs: Array<Error | undefined> = [];
  socket: FakeSocket | null = null;
  endedWith: unknown;
  options: RequestOptions & {
    autoSelectFamily?: boolean;
    autoSelectFamilyAttemptTimeout?: number;
    lookup?: (
      hostname: string,
      options: unknown,
      callback: (...args: unknown[]) => void,
    ) => void;
  };
  onResponse?: (res: IncomingMessage) => void;
  onEnd?: (req: FakeClientRequest) => void;

  constructor(
    options: RequestOptions,
    onResponse?: (res: IncomingMessage) => void,
  ) {
    super();
    this.options = options as FakeClientRequest['options'];
    this.onResponse = onResponse;
  }

  end(chunk?: unknown): this {
    this.endedWith = chunk;
    this.onEnd?.(this);
    return this;
  }

  destroy(err?: Error): this {
    this.destroyed = true;
    this.destroyCalls += 1;
    this.destroyArgs.push(err);
    if (err) {
      this.emit('error', err);
    }
    return this;
  }
}

const mockHttpRequest = vi.fn();
const mockHttpsRequest = vi.fn();

vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>();
  return {
    ...actual,
    request: (...args: unknown[]) => mockHttpRequest(...args),
  };
});

vi.mock('node:https', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:https')>();
  return {
    ...actual,
    request: (...args: unknown[]) => mockHttpsRequest(...args),
  };
});

import {
  EgressBlockedError,
  isPublicHttpTransportFailure,
  requestPublicHttp,
  type PublicUrlResolver,
} from './guarded-http';

describe('guarded-http deterministic multi-error, socket teardown, and async lookup guarantees', () => {
  beforeEach(() => {
    mockHttpRequest.mockReset();
    mockHttpsRequest.mockReset();
  });

  const dualStackResolver: PublicUrlResolver = async (raw) => ({
    url: new URL(raw),
    ip: '93.184.216.34',
    family: 4,
    addresses: [
      { address: '93.184.216.34', family: 4 },
      { address: '2001:db8::1', family: 6 },
    ],
  });

  it('rejects cleanly once and absorbs a second concurrent IPv6 ENETUNREACH error on ClientRequest without throwing unhandled error', async () => {
    const tlsError = new Error('SSL routines:tls_get_more_records:decryption failed');
    const ipv6UnreachError = Object.assign(
      new Error('connect ENETUNREACH 2001:db8::1:443 - Local (:::0)'),
      { code: 'ENETUNREACH', errno: -101, syscall: 'connect' },
    );
    const socket = new FakeSocket();
    let capturedReq!: FakeClientRequest;

    mockHttpsRequest.mockImplementation((options: RequestOptions, cb?: (res: IncomingMessage) => void) => {
      const req = new FakeClientRequest(options, cb);
      capturedReq = req;
      req.onEnd = () => {
        queueMicrotask(() => {
          req.emit('socket', socket);
          req.emit('error', tlsError);
          // Second concurrent error (e.g. losing Happy Eyeballs IPv6 socket) MUST NOT crash Node.
          req.emit('error', ipv6UnreachError);
        });
      };
      return req;
    });

    const caught = await requestPublicHttp(
      'https://dual-stack.example/path',
      { timeoutMs: 2_000 },
      { resolver: dualStackResolver },
    ).then(
      () => { throw new Error('expected rejection'); },
      (err: unknown) => err,
    );

    expect(caught).toBe(tlsError);
    expect(isPublicHttpTransportFailure(caught)).toBe(true);
    expect(isPublicHttpTransportFailure(ipv6UnreachError)).toBe(false);
    expect(capturedReq.destroyed).toBe(true);
    expect(socket.destroyed).toBe(true);
  });

  it('absorbs late error emitted directly on attached socket (and pre-attached request.socket) after settlement/destroy', async () => {
    const firstError = new Error('Client network socket disconnected before secure TLS connection');
    const lateSocketError = Object.assign(
      new Error('connect ENETUNREACH 2001:db8::1:443 - Local (:::0)'),
      { code: 'ENETUNREACH' },
    );
    const preAttachedSocket = new FakeSocket();
    const secondarySocket = new FakeSocket();

    mockHttpsRequest.mockImplementation((options: RequestOptions, cb?: (res: IncomingMessage) => void) => {
      const req = new FakeClientRequest(options, cb);
      req.socket = preAttachedSocket;
      req.onEnd = () => {
        queueMicrotask(() => {
          req.emit('socket', secondarySocket);
          req.emit('error', firstError);
          // Late errors emitted on both sockets after settlement & teardown MUST be absorbed.
          expect(() => preAttachedSocket.emit('error', lateSocketError)).not.toThrow();
          expect(() => secondarySocket.emit('error', lateSocketError)).not.toThrow();
        });
      };
      return req;
    });

    const caught = await requestPublicHttp(
      'https://late-socket-error.example/',
      { timeoutMs: 2_000 },
      { resolver: dualStackResolver },
    ).then(
      () => { throw new Error('expected rejection'); },
      (err: unknown) => err,
    );

    expect(caught).toBe(firstError);
    expect(isPublicHttpTransportFailure(caught)).toBe(true);
    expect(preAttachedSocket.destroyed).toBe(true);
    expect(secondarySocket.destroyed).toBe(true);
  });

  it('absorbs late socket and response errors after a successful 200 response', async () => {
    const socket = new FakeSocket();
    const res = new FakeResponse(200, { 'content-type': 'text/plain; charset=utf-8' });

    mockHttpsRequest.mockImplementation((options: RequestOptions, cb?: (res: IncomingMessage) => void) => {
      const req = new FakeClientRequest(options, cb);
      req.onEnd = () => {
        queueMicrotask(() => {
          req.emit('socket', socket);
          req.onResponse?.(res as unknown as IncomingMessage);
          res.emit('data', Buffer.from('ok-body', 'utf8'));
          res.emit('end');
          expect(() => socket.emit('error', new Error('late ECONNRESET'))).not.toThrow();
          expect(() => res.emit('error', new Error('late response error'))).not.toThrow();
          expect(() => req.emit('error', new Error('late request error'))).not.toThrow();
        });
      };
      return req;
    });

    const result = await requestPublicHttp(
      'https://ok-then-late-error.example/',
      { timeoutMs: 2_000 },
      { resolver: dualStackResolver },
    );

    expect(result.ok).toBe(true);
    expect(result.text).toBe('ok-body');
  });

  it('absorbs multiple response errors and errors emitted during response_too_large destroy without crashing', async () => {
    const socket = new FakeSocket();
    const res = new FakeResponse(200, { 'content-length': '999999' });
    res.emitErrorOnDestroy = new Error('aborted during content-length destroy');
    let capturedReq!: FakeClientRequest;

    mockHttpsRequest.mockImplementation((options: RequestOptions, cb?: (res: IncomingMessage) => void) => {
      const req = new FakeClientRequest(options, cb);
      capturedReq = req;
      req.onEnd = () => {
        queueMicrotask(() => {
          req.emit('socket', socket);
          req.onResponse?.(res as unknown as IncomingMessage);
          expect(() => res.emit('error', new Error('second response error'))).not.toThrow();
          expect(() => socket.emit('error', new Error('late socket ENETUNREACH'))).not.toThrow();
        });
      };
      return req;
    });

    const caught = await requestPublicHttp(
      'https://oversized.example/',
      { timeoutMs: 2_000, maxBytes: 128 },
      { resolver: dualStackResolver },
    ).then(
      () => { throw new Error('expected EgressBlockedError'); },
      (err: unknown) => err,
    );

    expect(caught).toBeInstanceOf(EgressBlockedError);
    expect(caught).toMatchObject({ code: 'response_too_large' });
    expect(isPublicHttpTransportFailure(caught)).toBe(false);
    expect(res.destroyed).toBe(true);
    expect(capturedReq.destroyed).toBe(true);
    expect(socket.destroyed).toBe(true);
  });

  it('absorbs late transport errors after wall-clock timeout and keeps timeout unmarked as transport failure', async () => {
    const socket = new FakeSocket();
    let capturedReq!: FakeClientRequest;

    mockHttpsRequest.mockImplementation((options: RequestOptions, cb?: (res: IncomingMessage) => void) => {
      const req = new FakeClientRequest(options, cb);
      capturedReq = req;
      req.onEnd = () => {
        req.emit('socket', socket);
      };
      return req;
    });

    const caught = await requestPublicHttp(
      'https://timeout-then-late-error.example/',
      { timeoutMs: 100 },
      { resolver: dualStackResolver },
    ).then(
      () => { throw new Error('expected timeout'); },
      (err: unknown) => err,
    );

    expect(caught).toMatchObject({ message: 'public_http_timeout' });
    expect(isPublicHttpTransportFailure(caught)).toBe(false);
    expect(capturedReq.destroyed).toBe(true);
    expect(socket.destroyed).toBe(true);

    // Late errors emitted after timeout teardown must not crash Node.
    expect(() => capturedReq.emit('error', new Error('late ENETUNREACH'))).not.toThrow();
    expect(() => socket.emit('error', new Error('late socket ENETUNREACH'))).not.toThrow();
  });

  it('defers custom pinned lookup asynchronously via process.nextTick while preserving strict IP pinning and Happy Eyeballs options', async () => {
    const targetAddresses = [
      { address: '93.184.216.34', family: 4 as const },
      { address: '2001:db8::1', family: 6 as const },
    ];
    let capturedOptions!: FakeClientRequest['options'];
    let capturedReq!: FakeClientRequest;

    mockHttpsRequest.mockImplementation((options: RequestOptions, cb?: (res: IncomingMessage) => void) => {
      const req = new FakeClientRequest(options, cb);
      capturedOptions = req.options;
      capturedReq = req;
      req.onEnd = () => {
        // Keep open until assertions below finish, then resolve cleanly.
      };
      return req;
    });

    const pending = requestPublicHttp(
      'https://pinned-async.example/test',
      { timeoutMs: 2_000 },
      {
        resolver: async (raw) => ({
          url: new URL(raw),
          ip: '93.184.216.34',
          family: 4,
          addresses: targetAddresses,
        }),
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(capturedOptions.agent).toBe(false);
    expect(capturedOptions.autoSelectFamily).toBe(true);
    expect(typeof capturedOptions.lookup).toBe('function');

    // 1. all=true lookup MUST NOT invoke callback synchronously!
    const allCb = vi.fn();
    capturedOptions.lookup!('attacker-rebind.example', { all: true }, allCb);
    expect(allCb).toHaveBeenCalledTimes(0);
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(allCb).toHaveBeenCalledTimes(1);
    expect(allCb).toHaveBeenCalledWith(null, [
      { address: '93.184.216.34', family: 4 },
      { address: '2001:db8::1', family: 6 },
    ]);
    // Returned array must be cloned so Node sorting cannot mutate target.addresses.
    const returnedList = allCb.mock.calls[0]![1] as Array<{ address: string; family: number }>;
    returnedList.reverse();
    expect(targetAddresses[0]!.address).toBe('93.184.216.34');

    // 2. Single-address lookup MUST also defer asynchronously and return pinned ip/family.
    const singleCb = vi.fn();
    capturedOptions.lookup!('attacker-rebind.example', {}, singleCb);
    expect(singleCb).toHaveBeenCalledTimes(0);
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(singleCb).toHaveBeenCalledTimes(1);
    expect(singleCb).toHaveBeenCalledWith(null, '93.184.216.34', 4);

    // 3. Deferred lookup scheduled just before request teardown is skipped cleanly.
    const postDestroyCb = vi.fn();
    capturedOptions.lookup!('pinned-async.example', { all: true }, postDestroyCb);
    const res = new FakeResponse(200, { 'content-type': 'text/plain' });
    capturedReq.onResponse?.(res as unknown as IncomingMessage);
    res.emit('data', Buffer.from('done', 'utf8'));
    res.emit('end');
    await pending;
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(postDestroyCb).toHaveBeenCalledTimes(0);
  });

  it('still rejects cleanly when request.destroy throws or is absent during teardown', async () => {
    const res = new FakeResponse(200, { 'content-length': '999999' });
    mockHttpsRequest.mockImplementation((options: RequestOptions, cb?: (res: IncomingMessage) => void) => {
      const req = new FakeClientRequest(options, cb);
      // Simulate a minimal stub without destroy() or throwing during teardown
      (req as unknown as { destroy?: unknown }).destroy = undefined;
      req.onEnd = () => {
        queueMicrotask(() => {
          req.onResponse?.(res as unknown as IncomingMessage);
        });
      };
      return req;
    });

    await expect(
      requestPublicHttp(
        'https://minimal-stub.example/',
        { timeoutMs: 2_000, maxBytes: 128 },
        { resolver: dualStackResolver },
      ),
    ).rejects.toMatchObject({ name: 'EgressBlockedError', code: 'response_too_large' });
  });
});
