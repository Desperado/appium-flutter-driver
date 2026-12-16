import assert from 'node:assert/strict';
import {once} from 'node:events';
import {it, mock} from 'node:test';

import {FlutterDriver} from '../lib/driver.js';
import {AndroidSession} from '../lib/platforms/android.js';
import {IosSession} from '../lib/platforms/ios.js';
import type {IsolateSocket} from '../lib/sessions/isolate_socket.js';
import {FakeVmService, noopLog, tcpPort} from './server.js';

for (const [platformName, Session] of [
  ['Android', AndroidSession],
  ['iOS', IosSession],
] as const) {
  it(`closes a pending ${platformName} VM connection without waiting for getVM`, {timeout: 5000}, async (t) => {
    const server = new FakeVmService({host: '127.0.0.1', port: 0});
    await once(server, 'listening');
    const requested = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    server.register('getVM', async () => {
      requested.resolve();
      await reply.promise;
      return {isolates: [{name: 'main', id: 'isolates/1'}]};
    });
    server.register('getIsolate', () => ({extensionRPCs: ['ext.flutter.driver']}));
    const closed = new Promise<void>((resolve) => server.once('connection', (ws) => ws.once('close', resolve)));
    const driver = new FlutterDriver({}, false);
    const caps = {platformName, observatoryWsUri: `ws://127.0.0.1:${tcpPort(server.wss)}/ws`, skipPortForward: true};
    driver._internalCaps = {...driver.caps, ...caps};
    driver._platformSession = new Session({} as never, caps, noopLog as never);
    driver.sessionId = 'test-session';
    t.after(async () => {
      reply.resolve();
      driver._socket?.dispose();
      await server.close();
    });

    const reconnect = assert.rejects(driver.execute('flutter:connectObservatoryWsUrl', []), /session ended/i);
    await requested.promise;
    await driver.deleteSession();
    await reconnect;
    await closed;
    assert.equal(server.wss.clients.size, 0);
    assert.equal(driver._socket, null);
    assert.equal(await driver.execute('flutter:getVMServiceUrl', []), null);
  });
}

it('discards a late socket without changing the replacement session', async () => {
  const driver = new FlutterDriver({}, false);
  driver._internalCaps = {...driver.caps, platformName: 'Android'};
  const session = new AndroidSession({} as never, {}, noopLog as never);
  driver._platformSession = session;
  const late = Promise.withResolvers<IsolateSocket>();
  session.vmServiceUrl = 'ws://127.0.0.1:1234/ws';
  mock.method(session, 'connect', () => late.promise);
  const reconnect = driver.execute('flutter:connectObservatoryWsUrl', []);
  await driver.deleteSession();

  const replacement = {dispose: mock.fn()} as unknown as IsolateSocket;
  driver._platformSession = new AndroidSession({} as never, {}, noopLog as never);
  driver._socket = replacement;
  driver._connectedVmServiceUrl = 'ws://127.0.0.1:5678/ws';
  const dispose = mock.fn();
  late.resolve({dispose} as unknown as IsolateSocket);
  await assert.rejects(reconnect, /session/i);
  assert.equal(dispose.mock.callCount(), 1);
  assert.equal(driver._socket, replacement);
  assert.equal(await driver.execute('flutter:getVMServiceUrl', []), 'ws://127.0.0.1:5678/ws');
});

it('disposes the attached mobile VM socket once when deleting the session', async () => {
  const driver = new FlutterDriver({}, false);
  driver._platformSession = new AndroidSession({} as never, {}, noopLog as never);
  const dispose = mock.fn();
  driver._socket = {dispose} as unknown as IsolateSocket;

  await driver.deleteSession();
  await driver.deleteSession();
  assert.equal(dispose.mock.callCount(), 1);
  assert.equal(driver._socket, null);
});
