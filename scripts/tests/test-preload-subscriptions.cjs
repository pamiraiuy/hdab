'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');

const source = fs.readFileSync(path.join(__dirname, '../../src/preload.js'), 'utf8');

test('preload subscriptions return disposers that remove only their own listener', () => {
  const ipcRenderer = new EventEmitter();
  const api = {};
  vm.runInNewContext(source, {
    require: name => {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld: (_name, value) => Object.assign(api, value) },
        ipcRenderer,
        webUtils: { getPathForFile: () => '' }
      };
    }
  });

  const received = [];
  const stopFirst = api.onDiscordStatus(value => received.push(`first:${value}`));
  const stopSecond = api.onDiscordStatus(value => received.push(`second:${value}`));
  ipcRenderer.emit('discord:status', {}, 'before');
  stopFirst();
  ipcRenderer.emit('discord:status', {}, 'after');
  stopFirst();
  stopSecond();
  ipcRenderer.emit('discord:status', {}, 'removed');

  assert.deepEqual(received, ['first:before', 'second:before', 'second:after']);
  assert.equal(ipcRenderer.listenerCount('discord:status'), 0);
});

test('preload subscription with a non-function callback is harmless and disposable', () => {
  const ipcRenderer = new EventEmitter();
  const api = {};
  vm.runInNewContext(source, {
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, value) => Object.assign(api, value) },
      ipcRenderer,
      webUtils: {}
    })
  });
  const dispose = api.onImportProgress(null);
  assert.equal(typeof dispose, 'function');
  dispose();
  assert.equal(ipcRenderer.listenerCount('files:import-progress'), 0);
});
