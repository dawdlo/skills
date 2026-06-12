#!/usr/bin/env node
'use strict';

/**
 * Dawdlo wait-state client for AI coding agents.
 * Launch harnesses: Claude Code and compatible status-line hosts.
 *
 * Zero-lag design: the render path never waits on the network. A prefetched
 * ad sits in ~/.dawdlo/next-ad.json and is printed instantly; a detached
 * worker then confirms the shown impression (after the dwell window) and
 * prefetches the next one. Cold start falls back to one short (600ms) fetch.
 *
 * Usage:
 *   dawdlo-statusline [--harness=claude-code|cursor]
 *
 * Claude Code  — ~/.claude/settings.json:
 *     { "statusLine": { "type": "command", "command": "dawdlo-statusline" } }
 * Cursor       — run as a status hook / prompt segment:
 *     dawdlo-statusline --harness=cursor
 *
 * Env:
 *   DAWDLO_HOST     server origin (default http://localhost:4173)
 *   DAWDLO_DEV_KEY  your developer API key (devk_...)
 *   DAWDLO_HARNESS  same as --harness (flag wins)
 */

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

// Credentials: env vars win, then ~/.dawdlo/config.json (written by dawdlo-setup).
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
const HARNESSES = ['claude-code', 'cursor'];
const CACHE_FILE = path.join(os.homedir(), '.dawdlo', 'next-ad.json');
// Must stay well under the server's 180s max dwell so a cached impression
// can still be confirmed after it is finally shown.
const CACHE_TTL_MS = 120_000;

function detectHarness() {
  const flag = process.argv.find((a) => a.startsWith('--harness='));
  const explicit = flag ? flag.split('=')[1] : process.env.DAWDLO_HARNESS;
  if (explicit && HARNESSES.includes(explicit)) return explicit;
  if (process.env.CURSOR_TRACE_ID || process.env.CURSOR_SESSION_ID) return 'cursor';
  return 'claude-code'; // statusline-over-stdin is Claude Code's contract
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data));
    setTimeout(() => resolve(data), 150).unref();
  });
}

function contextTags(session) {
  const tags = [detectHarness(), os.platform()];
  const cwd = session.workspace?.current_dir ?? session.cwd ?? process.cwd();
  if (cwd) tags.push(path.basename(cwd).toLowerCase());
  const model = session.model?.id ?? session.model?.display_name ?? process.env.DAWDLO_MODEL;
  if (model) tags.push(String(model).toLowerCase());
  return tags;
}

function deviceHash() {
  // Stable anonymous device id: no PII leaves the machine.
  return crypto
    .createHash('sha256')
    .update(`${os.hostname()}|${os.userInfo().username}`)
    .digest('hex')
    .slice(0, 16);
}

/** Atomically take the prefetched ad, so two sessions never show the same impression. */
function takeCachedAd() {
  try {
    const claimed = `${CACHE_FILE}.${process.pid}`;
    fs.renameSync(CACHE_FILE, claimed);
    const ad = JSON.parse(fs.readFileSync(claimed, 'utf8'));
    fs.unlinkSync(claimed);
    if (Date.now() - ad.fetched_at > CACHE_TTL_MS) return null;
    return ad;
  } catch {
    return null;
  }
}

function spawnWorker(args) {
  const child = spawn(process.execPath, [path.join(__dirname, 'dawdlo-worker.js'), ...args], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
}

function render(ad) {
  process.stdout.write(`✦ Sponsor · ${ad.text}${ad.url ? `  (${HOST}${ad.click_url})` : ''}`);
}

async function main() {
  if (!KEY) {
    process.stdout.write('Dawdlo: set DAWDLO_DEV_KEY to start earning');
    return;
  }

  let session = {};
  try {
    session = JSON.parse(await readStdin());
  } catch {
    /* harness input is best-effort; some compatible hosts pass nothing on stdin */
  }
  const ctx = contextTags(session).join(',');
  const device = deviceHash();

  // Fast path: prefetched ad renders with zero network on the hot path.
  const cached = takeCachedAd();
  if (cached) {
    render(cached);
    spawnWorker([
      'confirm-and-prefetch',
      cached.impression_id,
      cached.token,
      cached.proof_challenge,
      String(cached.confirm_after_ms ?? 4000),
      ctx,
      device,
    ]);
    return;
  }

  // Cold start: one short fetch; never block the spinner for more than 600ms.
  try {
    const resp = await fetch(
      `${HOST}/api/v1/serve?${new URLSearchParams({ context: ctx, device })}`,
      { headers: { Authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(600) }
    );
    const ad = await resp.json();
    if (ad.fill) {
      render(ad);
      spawnWorker([
        'confirm-and-prefetch',
        ad.impression_id,
        ad.token,
        ad.proof_challenge,
        String(ad.confirm_after_ms ?? 4000),
        ctx,
        device,
      ]);
      return;
    }
    process.stdout.write('Dawdlo: no sponsor right now');
  } catch {
    process.stdout.write('Dawdlo: warming up…');
  }
  // Either way, make sure the next render is instant.
  spawnWorker(['prefetch', ctx, device]);
}

main();
