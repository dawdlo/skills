#!/usr/bin/env node
'use strict';

/**
 * One-command developer onboarding:
 *
 *   node bin/dawdlo-setup.js [--host=https://dawdlo.com] [--yes]
 *
 * 1. Authorizes this terminal through a verified browser session
 * 2. Saves credentials to ~/.dawdlo/config.json (no env vars needed)
 * 3. Wires up every harness it can find:
 *      Claude Code — status line + shared skill + MCP tools
 *      Codex CLI   — shared skill + MCP tools
 *      Cursor      — prints the status-hook command
 *
 * Run it, answer two prompts, start earning.
 */

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline/promises');
const { spawnSync } = require('node:child_process');

const arg = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : undefined;
};
const YES = process.argv.includes('--yes');
const HOST = arg('host') ?? process.env.DAWDLO_HOST ?? 'http://localhost:4173';

const CONFIG_DIR = path.join(os.homedir(), '.dawdlo');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const STATUSLINE = path.resolve(__dirname, 'dawdlo-statusline.js');
const MCP_SERVER = path.resolve(__dirname, '..', 'mcp', 'server.js');
const SKILL_SOURCE = path.resolve(__dirname, '..', 'plugins', 'dawdlo', 'skills', 'dawdlo');

function hasCommand(command) {
  return spawnSync(command, ['--version'], { stdio: 'ignore' }).status === 0;
}

function installSkill(destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(SKILL_SOURCE, destination, { recursive: true, force: true });
}

function addMcp(command, args) {
  const probe = spawnSync(command, ['mcp', 'get', 'dawdlo'], { stdio: 'ignore' });
  if (probe.status === 0) return 'already configured';
  const added = spawnSync(command, args, { stdio: 'ignore' });
  return added.status === 0 ? 'configured' : 'manual setup required';
}

/**
 * Prompt helper that works both interactively (TTY) and with piped
 * answers (`printf 'a\nb\n' | dawdlo-setup`), which readline/promises
 * alone does not survive.
 */
async function makeAsk() {
  if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    return {
      ask: (q) => rl.question(q),
      close: () => rl.close(),
    };
  }
  const lines = await new Promise((resolve) => {
    let data = '';
    process.stdin.on('data', (c) => (data += c));
    process.stdin.on('end', () => resolve(data.split('\n')));
  });
  let i = 0;
  return {
    ask: (q) => {
      const answer = lines[i++] ?? '';
      process.stdout.write(`${q}${answer}\n`);
      return Promise.resolve(answer);
    },
    close: () => {},
  };
}

async function main() {
  const io = await makeAsk();
  console.log(`\n✦ Dawdlo setup — get paid while your agent thinks\n  marketplace: ${HOST}\n`);

  // ---- 1. account + terminal authorization ----
  let devKey = process.env.DAWDLO_DEV_KEY;
  let existingConfig = {};
  if (!devKey && fs.existsSync(CONFIG_FILE)) {
    try {
      existingConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      devKey = existingConfig.dev_key;
      if (devKey) console.log('Found existing key in ~/.dawdlo/config.json — reusing it.');
    } catch {
      /* corrupt config; recreate below */
    }
  }
  if (!devKey) {
    const existing = YES ? '' : await io.ask('Paste an existing devk_ key (or press Enter to authorize this terminal): ');
    if (existing.trim().startsWith('devk_')) {
      devKey = existing.trim();
    } else {
      const installationId = existingConfig.installation_id || crypto.randomBytes(24).toString('base64url');
      const res = await fetch(`${HOST}/api/v1/auth/device/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ installation_id: installationId, name: os.hostname() }),
      });
      const body = await res.json();
      if (!res.ok) {
        console.error(`\nAuthorization failed: ${body.error}`);
        process.exit(1);
      }
      console.log(`\nOpen this URL in your browser and sign in:\n  ${body.verification_uri}\n\nDevice code: ${body.user_code}\n`);
      const deadline = Date.now() + body.expires_in * 1000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, Math.max(2, body.interval) * 1000));
        const poll = await fetch(`${HOST}/api/v1/auth/device/poll`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ device_code: body.device_code, poll_secret: body.poll_secret }),
        });
        const result = await poll.json();
        if (poll.ok && result.status === 'approved') {
          devKey = result.api_key;
          existingConfig.installation_id = installationId;
          console.log('Terminal approved. Credential received and stored locally.');
          break;
        }
        if (poll.status === 429) await new Promise((resolve) => setTimeout(resolve, 5000));
        if (!poll.ok && ![429].includes(poll.status)) {
          console.error(`\nAuthorization failed: ${result.error}`);
          process.exit(1);
        }
      }
      if (!devKey) {
        console.error('\nAuthorization expired. Run setup again for a new code.');
        process.exit(1);
      }
    }
  }

  // verify the key before wiring anything up
  const me = await fetch(`${HOST}/api/v1/developers/me`, {
    headers: { Authorization: `Bearer ${devKey}` },
  });
  if (!me.ok) {
    console.error('\nThat key was rejected by the marketplace — aborting.');
    process.exit(1);
  }

  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ ...existingConfig, host: HOST, dev_key: devKey }, null, 2));
  fs.chmodSync(CONFIG_FILE, 0o600);
  console.log(`\nSaved credentials to ${CONFIG_FILE}`);

  // ---- 2. Claude Code ----
  const claudeSettings = path.join(os.homedir(), '.claude', 'settings.json');
  const statusLineCmd = `node ${STATUSLINE}`;
  if (fs.existsSync(path.dirname(claudeSettings))) {
    let settings = {};
    if (fs.existsSync(claudeSettings)) {
      try {
        settings = JSON.parse(fs.readFileSync(claudeSettings, 'utf8'));
      } catch {
        console.log(`! ${claudeSettings} is not valid JSON — skipping automatic edit.`);
        settings = null;
      }
    }
    if (settings) {
      const overwrite =
        !settings.statusLine ||
        YES ||
        (await io.ask('Claude Code already has a statusLine — replace it? [y/N] '))
          .trim()
          .toLowerCase() === 'y';
      if (overwrite) {
        if (fs.existsSync(claudeSettings)) {
          fs.copyFileSync(claudeSettings, `${claudeSettings}.dawdlo-backup`);
        }
        settings.statusLine = { type: 'command', command: statusLineCmd };
        fs.writeFileSync(claudeSettings, JSON.stringify(settings, null, 2));
        console.log(`✔ Claude Code wired up (${claudeSettings}, backup written).`);
      } else {
        console.log('  Skipped Claude Code statusLine.');
      }
    }
  } else {
    console.log('· Claude Code not detected (~/.claude missing) — snippet below if you install it later.');
  }

  if (hasCommand('claude')) {
    installSkill(path.join(os.homedir(), '.claude', 'skills', 'dawdlo'));
    const status = addMcp('claude', ['mcp', 'add', '--scope', 'user', 'dawdlo', '--', 'node', MCP_SERVER]);
    console.log(`✔ Claude Code skill installed; MCP ${status}.`);
  }

  if (hasCommand('codex')) {
    installSkill(path.join(os.homedir(), '.agents', 'skills', 'dawdlo'));
    const status = addMcp('codex', ['mcp', 'add', 'dawdlo', '--', 'node', MCP_SERVER]);
    console.log(`✔ Codex skill installed; MCP ${status}.`);
  }

  // ---- 3. fallback snippets ----
  console.log(`
Codex CLI fallback:
  codex mcp add dawdlo -- node "${MCP_SERVER}"

Claude Code plugin development:
  claude --plugin-dir "${path.resolve(__dirname, '..', 'plugins', 'dawdlo')}"

Cursor — run as a status hook / prompt segment:
  node ${STATUSLINE} --harness=cursor

Done. Open ${HOST} → Developers to watch earnings; withdraw any time via Stripe.
`);
  io.close();
}

main().catch((err) => {
  console.error(`Setup failed: ${err.message}`);
  process.exit(1);
});
