#!/usr/bin/env node
'use strict';

/**
 * Detached background worker for the Dawdlo statusline client.
 * All network I/O lives here so the render path never lags.
 *
 *   dawdlo-worker confirm-and-prefetch <impressionId> <token> <challenge> <dwellMs> <ctx> <device>
 *   dawdlo-worker prefetch <ctx> <device>
 */

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const fileConfig = (() => {
  try {
    return JSON.parse(
      fs.readFileSync(path.join(os.homedir(), '.dawdlo', 'config.json'), 'utf8')
    );
  } catch {
    return {};
  }
})();
const HOST = process.env.DAWDLO_HOST ?? fileConfig.host ?? 'http://localhost:4173';
const KEY = process.env.DAWDLO_DEV_KEY ?? fileConfig.dev_key;
const CACHE_DIR = path.join(os.homedir(), '.dawdlo');
const CACHE_FILE = path.join(CACHE_DIR, 'next-ad.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function confirm(impressionId, token) {
  try {
    await fetch(`${HOST}/api/v1/impressions/${impressionId}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    /* best effort — an unconfirmed impression simply never bills */
  }
}

async function heartbeat(impressionId, token, challenge) {
  const resp = await fetch(`${HOST}/api/v1/impressions/${impressionId}/heartbeat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token, challenge, visible: true, agent_active: true }),
    signal: AbortSignal.timeout(5000),
  });
  const body = await resp.json();
  if (!resp.ok || !body.challenge) throw new Error(body.error || 'heartbeat rejected');
  return body.challenge;
}

async function prefetch(ctx, device) {
  try {
    const resp = await fetch(
      `${HOST}/api/v1/serve?${new URLSearchParams({ context: ctx, device })}`,
      { headers: { Authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(5000) }
    );
    const ad = await resp.json();
    if (!ad.fill) return;
    ad.fetched_at = Date.now();
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const tmp = `${CACHE_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(ad));
    fs.renameSync(tmp, CACHE_FILE); // atomic publish
  } catch {
    /* next render falls back to the cold path */
  }
}

async function main() {
  const [, , mode, ...rest] = process.argv;
  if (mode === 'confirm-and-prefetch') {
    const [impressionId, token, initialChallenge, dwellMs, ctx, device] = rest;
    try {
      const nextChallenge = await heartbeat(impressionId, token, initialChallenge);
      await sleep(Number(dwellMs ?? 4000) + 100);
      await heartbeat(impressionId, token, nextChallenge);
      await confirm(impressionId, token);
    } catch {
      /* no continuous proof means no billing */
    }
    await prefetch(ctx, device);
  } else if (mode === 'prefetch') {
    const [ctx, device] = rest;
    await prefetch(ctx, device);
  }
}

main();
