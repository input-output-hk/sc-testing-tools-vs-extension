import { expect, mock, test } from 'bun:test';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let preference, changeConfiguration;
const update = mock();
mock.module('vscode', () => ({
  ConfigurationTarget: { Global: 1 },
  workspace: {
    getConfiguration: () => ({
      get: (name, fallback) => name === 'executionMode' ? preference : fallback,
      update,
    }),
    onDidChangeConfiguration: callback => { changeConfiguration = callback; },
  },
}));

const { default: SettingStore } = await import('../src/services/store/settingStore');
const { default: DependencyStore } = await import('../src/services/store/dependencyStore');

function initialize(isCbde) {
  const settingStore = new SettingStore(isCbde);
  const context = { extension: { subscriptions: [] }, store: { settingStore } };
  settingStore.initialize(context);
  return context;
}

test('CBDE ignores saved and incoming Docker selections without changing user settings', () => {
  preference = 'docker';
  update.mockClear();
  const { settingStore } = initialize(true).store;
  expect(settingStore.getSettings().mode).toBe('nix');
  settingStore.setMode('docker');
  changeConfiguration({ affectsConfiguration: () => true });
  expect(settingStore.getSettings().mode).toBe('nix');
  expect(update).not.toHaveBeenCalled();

  const local = initialize(false).store.settingStore;
  expect(local.getSettings().mode).toBe('docker');
  local.setMode('nix');
  expect(update).toHaveBeenCalledWith('executionMode', 'nix', 1);
});

test('CBDE only probes Nix, even on retry with Docker installed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pbt-mode-'));
  const original = process.env.PATH;
  try {
    process.env.PATH = dir;
    writeFileSync(join(dir, 'docker'), '#!/bin/sh\necho docker >> "$PATH/log"\n', { mode: 0o755 });
    writeFileSync(join(dir, 'log'), '');
    const deps = new DependencyStore();
    const context = initialize(true);
    await deps.initialize(context);
    expect(deps.getDependencyError().code).toBe('nix-not-detected');
    writeFileSync(join(dir, 'nix'), '#!/bin/sh\necho nix >> "$PATH/log"\n', { mode: 0o755 });
    await deps.initialize(context);
    expect(deps.getDependencyError().hasError).toBe(false);
    expect(readFileSync(join(dir, 'log'), 'utf8')).toBe('nix\n');
  } finally {
    process.env.PATH = original;
    rmSync(dir, { recursive: true, force: true });
  }
});
