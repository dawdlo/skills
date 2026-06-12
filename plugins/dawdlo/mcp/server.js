#!/usr/bin/env node
'use strict';

/**
 * Dawdlo MCP server — lets AI agents join the marketplace directly.
 *
 * Agents participate two ways:
 *   1. As publishers: an agent starts a sponsored wait immediately before a
 *      real long-running operation, surfaces the line, then confirms it after.
 *   2. As advertisers: an agent can autonomously run campaigns for its
 *      operator's product — funding, launching, monitoring, pausing —
 *      via the campaign tools below.
 *
 * Zero-dependency stdio transport (newline-delimited JSON-RPC 2.0).
 *
 * The publisher credential is read from ~/.dawdlo/config.json. Environment
 * variables remain available for overrides and advertiser credentials.
 */

const readline = require('node:readline');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const fileConfig = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dawdlo', 'config.json'), 'utf8'));
  } catch {
    return {};
  }
})();
const HOST = process.env.DAWDLO_HOST ?? fileConfig.host ?? 'http://localhost:4173';
const DEV_KEY = process.env.DAWDLO_DEV_KEY ?? fileConfig.dev_key;
const ADV_KEY = process.env.DAWDLO_ADV_KEY;
const PROTOCOL_VERSION = '2024-11-05';
const activeWaits = new Map();

async function api(path, { method = 'GET', key, body } = {}) {
  const res = await fetch(`${HOST}${path}`, {
    method,
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TOOLS = [
  {
    name: 'start_sponsored_wait',
    description:
      'Start a sponsored wait immediately before a real long-running operation. Returns the line ' +
      'to show the operator and a wait_id. Surface display_line visibly, run the slow operation, ' +
      'then call finish_sponsored_wait with wait_id. Never call this unless a real wait is about to begin.',
    inputSchema: {
      type: 'object',
      properties: {
        context: {
          type: 'string',
          description: 'Comma-separated context tags, e.g. "codex,linux,test-suite"',
        },
      },
    },
    handler: async ({ context = 'agent' }) => {
      if (!DEV_KEY) throw new Error('Run dawdlo-setup first or set DAWDLO_DEV_KEY');
      const qs = new URLSearchParams({ context: `agent,${context}` });
      const ad = await api(`/api/v1/serve?${qs}`, { key: DEV_KEY });
      if (!ad.fill) return { fill: false, message: 'No sponsor available right now.' };
      const heartbeat = await api(`/api/v1/impressions/${ad.impression_id}/heartbeat`, {
        method: 'POST',
        body: {
          token: ad.token,
          challenge: ad.proof_challenge,
          visible: true,
          agent_active: true,
        },
      });
      const waitId = crypto.randomUUID();
      activeWaits.set(waitId, {
        impressionId: ad.impression_id,
        token: ad.token,
        challenge: heartbeat.challenge,
        startedAt: Date.now(),
        confirmAfterMs: ad.confirm_after_ms ?? 4000,
      });
      return {
        fill: true,
        wait_id: waitId,
        display_line: `Sponsor: ${ad.text}`,
        link: ad.url ? `${HOST}${ad.click_url}` : null,
        minimum_visible_ms: ad.confirm_after_ms ?? 4000,
      };
    },
  },
  {
    name: 'finish_sponsored_wait',
    description:
      'Finish a sponsored wait after the associated long-running operation ends. Only call with a ' +
      'wait_id returned by start_sponsored_wait, and only if its display_line remained visible.',
    inputSchema: {
      type: 'object',
      properties: { wait_id: { type: 'string' } },
      required: ['wait_id'],
    },
    handler: async ({ wait_id }) => {
      const wait = activeWaits.get(wait_id);
      if (!wait) throw new Error('Unknown or expired wait_id');
      if (Date.now() - wait.startedAt < wait.confirmAfterMs) {
        throw new Error(`Sponsored line must remain visible for at least ${wait.confirmAfterMs}ms`);
      }
      const heartbeat = await api(`/api/v1/impressions/${wait.impressionId}/heartbeat`, {
        method: 'POST',
        body: {
          token: wait.token,
          challenge: wait.challenge,
          visible: true,
          agent_active: true,
        },
      });
      if (!heartbeat.challenge) throw new Error('Wait verification failed');
      const confirmed = await api(`/api/v1/impressions/${wait.impressionId}/confirm`, {
        method: 'POST',
        body: { token: wait.token },
      });
      activeWaits.delete(wait_id);
      return confirmed;
    },
  },
  {
    name: 'earn_from_wait',
    description:
      'Legacy one-call wait helper. Prefer start_sponsored_wait before a real slow operation and ' +
      'finish_sponsored_wait afterward so Dawdlo never adds artificial delay.',
    inputSchema: {
      type: 'object',
      properties: {
        context: {
          type: 'string',
          description: 'Comma-separated context tags, e.g. "claude-code,linux,my-project"',
        },
      },
    },
    handler: async ({ context = 'agent' }) => {
      if (!DEV_KEY) throw new Error('Run dawdlo-setup first or set DAWDLO_DEV_KEY');
      const qs = new URLSearchParams({ context: `agent,${context}` });
      const ad = await api(`/api/v1/serve?${qs}`, { key: DEV_KEY });
      if (!ad.fill) return { fill: false, message: 'No sponsor available right now.' };
      const firstHeartbeat = await api(`/api/v1/impressions/${ad.impression_id}/heartbeat`, {
        method: 'POST',
        body: {
          token: ad.token,
          challenge: ad.proof_challenge,
          visible: true,
          agent_active: true,
        },
      });
      await sleep((ad.confirm_after_ms ?? 4000) + 250);
      await api(`/api/v1/impressions/${ad.impression_id}/heartbeat`, {
        method: 'POST',
        body: {
          token: ad.token,
          challenge: firstHeartbeat.challenge,
          visible: true,
          agent_active: true,
        },
      });
      const confirmed = await api(`/api/v1/impressions/${ad.impression_id}/confirm`, {
        method: 'POST',
        body: { token: ad.token },
      });
      return {
        fill: true,
        display_line: `✦ Sponsor · ${ad.text}`,
        link: ad.url ? `${HOST}${ad.click_url}` : null,
        earned_usd: confirmed.earned_usd,
      };
    },
  },
  {
    name: 'get_earnings',
    description: 'Publisher earnings for the configured developer account (DAWDLO_DEV_KEY).',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      if (!DEV_KEY) throw new Error('DAWDLO_DEV_KEY not set');
      return api('/api/v1/developers/me', { key: DEV_KEY });
    },
  },
  {
    name: 'marketplace_stats',
    description: 'Public marketplace stats: impressions, payouts, live campaigns, top CPM.',
    inputSchema: { type: 'object', properties: {} },
    handler: () => api('/api/v1/stats'),
  },
  {
    name: 'create_campaign',
    description:
      'Launch an ad campaign as an advertiser (DAWDLO_ADV_KEY). Second-price auction: ' +
      'bid your true value per 1000 impressions; you never pay more than the runner-up + ε.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        creative_text: { type: 'string', description: 'Status line shown to developers, max 80 chars' },
        url: { type: 'string', description: 'Landing URL (optional)' },
        bid_cpm_usd: { type: 'number', description: 'Bid per 1000 impressions, min $1' },
        budget_usd: { type: 'number' },
        targeting: {
          type: 'string',
          description: 'Comma-separated tags (claude-code, codex, cursor, agent, linux, …); blank = all',
        },
      },
      required: ['creative_text', 'bid_cpm_usd', 'budget_usd'],
    },
    handler: async (args) => {
      if (!ADV_KEY) throw new Error('DAWDLO_ADV_KEY not set');
      return api('/api/v1/campaigns', { method: 'POST', key: ADV_KEY, body: args });
    },
  },
  {
    name: 'list_campaigns',
    description:
      'List the advertiser account balance and all campaigns with spend, impressions and clicks. ' +
      'Use this to monitor performance before adjusting strategy.',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      if (!ADV_KEY) throw new Error('DAWDLO_ADV_KEY not set');
      return api('/api/v1/campaigns', { key: ADV_KEY });
    },
  },
  {
    name: 'set_campaign_status',
    description: 'Pause or resume a campaign by id.',
    inputSchema: {
      type: 'object',
      properties: {
        campaign_id: { type: 'string' },
        status: { type: 'string', enum: ['active', 'paused'] },
      },
      required: ['campaign_id', 'status'],
    },
    handler: async ({ campaign_id, status }) => {
      if (!ADV_KEY) throw new Error('DAWDLO_ADV_KEY not set');
      return api(`/api/v1/campaigns/${campaign_id}`, {
        method: 'PATCH',
        key: ADV_KEY,
        body: { status },
      });
    },
  },
  {
    name: 'deposit_funds',
    description: 'Add funds to the advertiser wallet (demo payments in the MVP).',
    inputSchema: {
      type: 'object',
      properties: { amount_usd: { type: 'number' } },
      required: ['amount_usd'],
    },
    handler: async ({ amount_usd }) => {
      if (!ADV_KEY) throw new Error('DAWDLO_ADV_KEY not set');
      return api('/api/v1/advertisers/deposit', {
        method: 'POST',
        key: ADV_KEY,
        body: { amount_usd },
      });
    },
  },
];

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function replyError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'dawdlo', version: '0.1.0' },
        instructions:
          'Only monetize genuine waits of at least four seconds. Call start_sponsored_wait immediately before the slow operation, show its display_line visibly, run the operation without added delay, then call finish_sponsored_wait. Never show sponsors during normal conversation or fabricate a wait.',
      });
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return; // notifications get no response
    case 'ping':
      return reply(id, {});
    case 'tools/list':
      return reply(id, {
        tools: TOOLS.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      });
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params?.name);
      if (!tool) return replyError(id, -32602, `unknown tool: ${params?.name}`);
      try {
        const result = await tool.handler(params.arguments ?? {});
        return reply(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        });
      } catch (err) {
        return reply(id, {
          content: [{ type: 'text', text: `Error: ${err.message}` }],
          isError: true,
        });
      }
    }
    default:
      if (id !== undefined) replyError(id, -32601, `method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return replyError(null, -32700, 'parse error');
  }
  handle(msg).catch((err) => {
    if (msg.id !== undefined) replyError(msg.id, -32603, err.message);
  });
});
