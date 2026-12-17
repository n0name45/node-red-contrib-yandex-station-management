'use strict';
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

// Run the real node registration and polling code without Node-RED, cloud
// requests, UDP sockets, or real timers. Each fixture has a fresh module scope.
function fixture() {
    let constructor;
    let discover = () => Promise.resolve([]);
    const calls = [];
    const polls = [];
    const logs = [];
    const module = { exports: {} };
    const source = process.env.YANDEX_SOURCE || path.resolve(__dirname, '../nodes/yandex-login.js');
    const wsInstances = [];
    const emitters = {};
    // active intervals (poll -> delay) so tests can assert nothing leaks
    const intervals = new Map();
    const mocks = {
        'request-promise': () => Promise.resolve(JSON.stringify({ devices: [] })),
        'node-dns-sd': { discover: options => { calls.push(options); return discover(); } },
        'node-dns-sd/lib/dns-sd-parser': {},
        ws: class WebSocket {
            constructor() { this.readyState = 1; this.handlers = {}; wsInstances.push(this); }
            on(event, fn) { this.handlers[event] = fn; }
            send() {}
            terminate() { this.readyState = 3; this.terminated = true; }
            removeAllListeners() {}
        }
    };
    vm.runInNewContext(fs.readFileSync(source, 'utf8'), {
        module,
        require: name => {
            assert.ok(Object.hasOwn(mocks, name), 'unexpected dependency: ' + name);
            return mocks[name];
        },
        setInterval: (fn, delay, ...args) => {
            const poll = () => fn(...args);
            polls.push(poll);
            intervals.set(poll, delay);
            return poll;
        },
        clearInterval: poll => { intervals.delete(poll); },
        setTimeout: () => 0,
        clearTimeout: () => {},
        console
    }, { filename: source });
    module.exports({
        nodes: {
            registerType: (name, node) => { constructor = node; },
            createNode: (node, config) => {
                const events = new EventEmitter();
                for (const method of ['on', 'emit', 'removeListener', 'setMaxListeners']) {
                    node[method] = events[method].bind(events);
                }
                emitters[config.id] = events;
                node.id = config.id;
                node.credentials = { token: 'test-only-token' };
                node.log = message => logs.push(message);
                node.error = message => logs.push(message);
            }
        },
        httpAdmin: { get: () => {} },
        auth: { needsPermission: () => () => {} }
    });
    return {
        calls, polls, logs, wsInstances, intervals,
        create: id => new constructor({ id, debugFlag: true }),
        discover: fn => { discover = fn; },
        close: id => { if (emitters[id]) { emitters[id].emit('close'); } }
    };
}

test('two login nodes share one discovery and both receive its result', async () => {
    const f = fixture();
    const pending = deferred();
    f.discover(() => pending.promise);
    const received = [];
    f.create('first').on('refreshHttpDNS', result => received.push(result));
    f.create('second').on('refreshHttpDNS', result => received.push(result));
    await tick();
    const count = f.calls.length;
    const result = [];
    pending.resolve(result);
    await tick();
    assert.equal(count, 1);
    assert.equal(f.calls[0].name, '_yandexio._tcp.local');
    assert.equal(received.length, 2);
    assert.ok(received.every(value => value === result));
});

test('repeated polling during a slow search shares the pending operation', async () => {
    const f = fixture();
    const pending = deferred();
    f.discover(() => pending.promise);
    f.create('first');
    await tick();
    f.polls[0]();
    f.polls[0]();
    await tick();
    const count = f.calls.length;
    pending.resolve([]);
    await tick();
    assert.equal(count, 1);
});

test('a later poll starts a fresh discovery after success', async () => {
    const f = fixture();
    f.create('first');
    await tick();
    assert.equal(f.calls.length, 1);
    f.polls[0]();
    await tick();
    assert.equal(f.calls.length, 2);
});

test('shared discovery rejection reaches both callers and allows retry', async () => {
    const f = fixture();
    const pending = deferred();
    f.discover(() => pending.promise);
    f.create('first');
    f.create('second');
    await tick();
    const count = f.calls.length;
    const error = new Error('socket bind failed');
    pending.reject(error);
    await tick();
    assert.equal(count, 1);
    assert.equal(f.logs.filter(value => value === error).length, 2);
    f.discover(() => Promise.resolve([]));
    f.polls[0]();
    await tick();
    assert.equal(f.calls.length, 2);
});

test('synchronous discovery errors are handled and do not prevent retry', async () => {
    const f = fixture();
    const error = new Error('socket setup failed');
    f.discover(() => { throw error; });
    f.create('first');
    await tick();
    assert.ok(f.logs.includes(error));
    f.discover(() => Promise.resolve([]));
    f.polls[0]();
    await tick();
    assert.equal(f.calls.length, 2);
});

test('a login node created during discovery joins the existing search', async () => {
    const f = fixture();
    const pending = deferred();
    f.discover(() => pending.promise);
    const node = f.create('first');
    await tick();
    const received = [];
    f.create('second').on('refreshHttpDNS', value => received.push(value));
    await tick();
    const count = f.calls.length;
    pending.resolve([]);
    await tick();
    assert.equal(count, 1);
    assert.equal(received.length, 1);
});

test('flow stop severs live station websockets (no orphaned sockets on deploy)', async () => {
    const f = fixture();
    const node = f.create('first');
    const fakeWs = {
        readyState: 1,
        terminate() { this.terminated = true; },
        removeAllListeners() { this.listenersRemoved = true; }
    };
    node.deviceList.push({ id: 'dev1', ws: fakeWs });
    f.close('first');
    assert.equal(fakeWs.terminated, true);
    assert.equal(fakeWs.listenersRemoved, true);
    assert.equal(node.deviceList.length, 0);
});

test('reinit is single-flight and severs the old socket', async () => {
    const f = fixture();
    const node = f.create('first');
    const oldWs = { readyState: 1, terminate() { this.terminated = true; }, removeAllListeners() {} };
    node.deviceList.push({
        id: 'dev1',
        address: '192.0.2.231',
        port: 1961,
        glagol: { security: { server_private_key: 'k', server_certificate: 'c' } },
        ws: oldWs
    });
    const r1 = node.reinitDevice('dev1', 'mgr1');
    const r2 = node.reinitDevice('dev1', 'mgr1');
    assert.equal(r1, 'reinit');
    assert.equal(r2, 'reinit already in progress');
    assert.equal(oldWs.terminated, true);
    await tick();
    assert.equal(node.deviceList[0].reinitInFlight, false);
    assert.equal(f.wsInstances.length, 1);
    assert.equal(node.deviceList[0].ws, f.wsInstances[0]);
});

test('ping interval does not accumulate across reconnects (softwareVersion storm)', async () => {
    const f = fixture();
    const node = f.create('first');
    node.deviceList.push({
        id: 'dev1',
        address: '192.0.2.231',
        port: 1961,
        glagol: { security: { server_private_key: 'k', server_certificate: 'c' } }
    });
    const pingCount = () => [...f.intervals.values()].filter(delay => delay === 1500).length;

    // первое подключение: ровно один ping-интервал
    node.reinitDevice('dev1', 'mgr1');
    await tick();
    const ws1 = node.deviceList[0].ws;
    ws1.handlers.open();
    assert.equal(pingCount(), 1, 'open sets exactly one ping interval');

    // штатное закрытие: интервал снят (без этого сирота слала softwareVersion вечно)
    ws1.handlers.close(1000, 'normal');
    assert.equal(pingCount(), 0, 'close removes the ping interval');

    // переподключение на новый сокет: снова ровно один, не два
    node.reinitDevice('dev1', 'mgr2');
    await tick();
    const ws2 = node.deviceList[0].ws;
    ws2.handlers.open();
    assert.equal(pingCount(), 1, 'reopen sets exactly one interval, not two');

    // close устаревшего сокета не трогает живое соединение и не плодит интервалы
    ws1.handlers.close(1000, 'stale');
    assert.equal(pingCount(), 1, 'stale socket close keeps the live interval');

    ws2.handlers.close(1000, 'normal');
    assert.equal(pingCount(), 0, 'live close removes the interval');
});
