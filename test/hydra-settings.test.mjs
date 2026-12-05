import test from 'node:test';
import assert from 'node:assert/strict';

import { mergeWithDefaults, overlayConfig } from '../lib/hydra-config.mjs';
import { classifyOperatorMode } from '../lib/hydra-agents.mjs';
import {
  choiceHintText,
  contextDisplayLines,
  preparePromptChoices,
} from '../lib/hydra-prompt-choice.mjs';
import { buildDiagnostics, parseModelUpdate } from '../lib/hydra-gui.mjs';
import { handleReadRoute } from '../lib/daemon/read-routes.mjs';

test('partial settings save keeps other sections and recommendation notes', () => {
  const file = {
    models: {
      claude: { default: 'claude-sonnet-4-6', fast: 'fast-id', cheap: 'cheap-id', active: 'claude-opus-4-6' },
    },
    recommendations: {
      concierge: { note: 'vlastní poznámka', models: ['gpt-5.6-terra'] },
    },
    agents: { customAgents: [], subAgents: { enabled: true } },
  };
  const patch = { agents: { customAgents: [{ name: 'extra' }] } };
  const merged = mergeWithDefaults(overlayConfig(file, patch));

  assert.equal(merged.models.claude.active, 'claude-opus-4-6');
  assert.equal(merged.models.claude.fast, 'fast-id');
  assert.equal(merged.recommendations.concierge.note, 'vlastní poznámka');
  assert.equal(merged.agents.customAgents[0].name, 'extra');
  assert.equal(merged.agents.subAgents.enabled, true);
  assert.ok(merged.recommendations.architect.models.length > 0);
});

test('mergeWithDefaults does not replace a custom recommendation with the built-in note', () => {
  const merged = mergeWithDefaults({
    recommendations: {
      concierge: { note: 'vlastní poznámka', models: ['gpt-5.6-terra'] },
    },
  });
  assert.equal(merged.recommendations.concierge.note, 'vlastní poznámka');
  assert.deepEqual(merged.recommendations.concierge.models, ['gpt-5.6-terra']);
});

test('routing mode save does not clear model overrides', () => {
  const file = {
    mode: 'performance',
    routing: { mode: 'balanced', councilGate: true },
    models: { claude: { default: 'claude-sonnet-4-6', active: 'claude-opus-4-6' } },
  };
  const cfg = mergeWithDefaults(file);
  cfg.routing = { ...cfg.routing, mode: 'economy' };
  const saved = mergeWithDefaults(overlayConfig(file, cfg));
  assert.equal(saved.routing.mode, 'economy');
  assert.equal(saved.routing.councilGate, true);
  assert.equal(saved.models.claude.active, 'claude-opus-4-6');
  assert.equal(saved.mode, 'performance');
});

test('classifyOperatorMode accepts routing tiers and orchestration modes', () => {
  assert.deepEqual(classifyOperatorMode('economy'), { kind: 'routing', mode: 'economy' });
  assert.deepEqual(classifyOperatorMode(' Balanced '), { kind: 'routing', mode: 'balanced' });
  assert.deepEqual(classifyOperatorMode('council'), { kind: 'orchestration', mode: 'council' });
  assert.equal(classifyOperatorMode('custom').kind, 'invalid');
  assert.equal(classifyOperatorMode('nope').kind, 'invalid');
});

test('choice prompts show string context, descriptions, and a freeform row', () => {
  const lines = contextDisplayLines('Agent: claude\nModel: (agent default)', 40);
  assert.ok(lines.some((line) => line.includes('Agent: claude')));
  assert.ok(lines.some((line) => line.includes('Model:')));
  assert.equal(choiceHintText({ description: '(current)' }), '(current)');
  assert.equal(choiceHintText({ hint: 'typed' }), 'typed');

  const choices = preparePromptChoices({
    allowFreeform: true,
    freeformHint: 'Enter a model ID',
    choices: [{ label: 'gpt-5.6-terra', value: 'gpt-5.6-terra' }],
  });
  assert.equal(choices.at(-1).freeform, true);
  assert.equal(choices.at(-1).label, 'Enter a model ID');
});

test('persona custom-name choice is a real freeform control', () => {
  const choices = preparePromptChoices({
    choices: [
      { label: 'Hydra', value: 'Hydra' },
      { label: 'Custom (type below)', value: '__freeform__', freeform: true },
    ],
  });
  assert.equal(choices.filter((choice) => choice.freeform).length, 1);
  assert.equal(choices[1].freeform, true);
});

test('GUI model menu rejects unknown agents and blank models', () => {
  assert.equal(parseModelUpdate({ agent: 'local', model: 'x' }).ok, false);
  assert.equal(parseModelUpdate({ agent: 'claude', model: '' }).ok, false);
  assert.equal(parseModelUpdate({ agent: 'claude', model: 'claude-sonnet-4-6' }).ok, true);
  assert.equal(parseModelUpdate({ agent: 'Opus', model: 'auto' }).agent, 'opus');
});

test('diagnostics checks Copilot and still skips Gemini', () => {
  const present = new Set(['claude', 'codex']);
  const results = buildDiagnostics((name) => present.has(name));
  const byId = Object.fromEntries(results.map((row) => [row.id, row]));
  assert.equal(byId.claude.ok, true);
  assert.equal(byId.copilot.ok, false);
  assert.equal(byId.copilot.detailKey, 'diagCopilotMissing');
  assert.equal(byId.codex.ok, true);
  assert.equal(byId.gemini.skip, true);
});

test('GET /status exposes tasks and acknowledged handoffs', async () => {
  let sent = null;
  const handled = await handleReadRoute({
    method: 'GET',
    route: '/status',
    readState: () => ({
      tasks: [{ id: 't1', status: 'blocked', title: 'Fix settings' }],
      handoffs: [{ id: 'h1', acknowledgedAt: '2026-01-01T00:00:00.000Z' }],
      activeSession: { id: 's1', status: 'paused' },
    }),
    sendJson: (_res, code, data) => { sent = { code, data }; },
  });
  assert.equal(handled, true);
  assert.equal(sent.code, 200);
  assert.equal(sent.data.tasks[0].id, 't1');
  assert.equal(sent.data.handoffs[0].acknowledged, true);
  assert.equal(sent.data.activeSession.status, 'paused');
});
