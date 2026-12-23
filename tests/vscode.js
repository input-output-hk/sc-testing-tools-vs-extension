import { mock } from 'bun:test';

export const update = mock();
export let changeConfiguration;
mock.module('vscode', () => ({
  Range: class {},
  ConfigurationTarget: { Global: 1 },
  workspace: {
    getConfiguration: () => ({
      get: (name, fallback) => name === 'executionMode' ? 'docker' : fallback,
      update,
    }),
    onDidChangeConfiguration: callback => { changeConfiguration = callback; },
  },
}));
