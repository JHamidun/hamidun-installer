'use strict';

/**
 * hermes.js — Hermes Safe Harness Provider (component `hermes`, command `hermes-harness`).
 *
 * Mirrors scripts/windows/hermes.ps1 and scripts/macos/hermes.sh:
 *   • a host Hermes already on the machine (HERMES_HOME, %LOCALAPPDATA%\hermes, ~/.hermes,
 *     ~/.local/bin/hermes(.exe|.cmd)) is never touched — the installer skips (exit 120);
 *   • otherwise the pinned PyPI package hermes-agent==0.19.0 goes into an isolated venv
 *     ~/.ai-driverpack/hermes/venv, profile ~/.ai-driverpack/hermes/config.yaml, and the
 *     `hermes-harness` wrapper runs that venv's `hermes` with HERMES_HOME pointing there.
 * Detection uses only the environment and the home directory passed in — no host-specific
 * absolute paths (no drive letters), so it behaves the same on every machine.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const COMPONENT_ID = 'hermes';
const ALIASES = Object.freeze([COMPONENT_ID]);
const COMMAND = 'hermes-harness';
const BUNDLED_VERSION = '0.19.0';
const PACKAGE_NAME = 'hermes-agent';
const PACKAGE_SPEC = `${PACKAGE_NAME}==${BUNDLED_VERSION}`;

function existsSafe(p) {
  try { return !!p && fs.existsSync(p); } catch (e) { return false; }
}

/**
 * Host Hermes candidates for a platform (the same list the install scripts guard).
 * @returns {string[]}
 */
function hostHermesCandidates(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const home = opts.home || os.homedir();
  const out = [];
  if (env.HERMES_HOME && typeof env.HERMES_HOME === 'string') out.push(env.HERMES_HOME);
  if (platform === 'win32') {
    const P = path.win32;
    const localAppData = env.LOCALAPPDATA || P.join(home, 'AppData', 'Local');
    out.push(P.join(localAppData, 'hermes'));
    out.push(P.join(home, '.hermes'));
    out.push(P.join(home, '.local', 'bin', 'hermes.exe'));
    out.push(P.join(home, '.local', 'bin', 'hermes.cmd'));
  } else {
    out.push(path.join(home, '.hermes'));
  }
  return out;
}

/**
 * detectHostHermes(opts)
 * Detects whether an existing (host) Hermes installation exists on the machine.
 * The isolated profile this installer creates (~/.ai-driverpack/hermes) is NOT a host install.
 */
function detectHostHermes(opts = {}) {
  return hostHermesCandidates(opts).some(existsSafe);
}

/**
 * getHermesMetadata(env)
 * Returns harness descriptor conforming to PROJECT.md § Interface Contracts:
 * If hostHasHermes === true, Hermes is marked installed: true, disabled: true with tooltip.
 */
function getHermesMetadata(env = { hostHasHermes: false }) {
  const isHost = env && env.hostHasHermes === true;
  const meta = {
    id: COMPONENT_ID,
    componentId: COMPONENT_ID,
    aliases: ALIASES.slice(),
    command: COMMAND,
    name: 'Hermes Safe Harness',
    description: 'Autonomous Hermes agent (hermes-agent 0.19.0 in an isolated venv) with host-preservation guard',
    installed: isHost,
    disabled: isHost,
    bundledVersion: BUNDLED_VERSION,
    packageSpec: PACKAGE_SPEC
  };

  if (isHost) {
    meta.tooltip = 'Existing host installation preserved';
  }

  return meta;
}

/**
 * assertHermesSafe(targetDir, opts)
 * Prevents installer from writing into an existing host Hermes config or directory.
 */
function assertHermesSafe(targetDir, opts = {}) {
  if (!targetDir) return { safe: true };

  const hostPresent = detectHostHermes(opts);
  const configPath = path.join(targetDir, 'config.yaml');

  if (hostPresent) {
    if (existsSafe(configPath)) {
      return {
        safe: false,
        skip: true,
        reason: 'host_preserved',
        message: 'Host Hermes configuration preserved; skipping modification'
      };
    }
  }

  return { safe: true, skip: false };
}

module.exports = {
  COMPONENT_ID,
  ALIASES,
  COMMAND,
  BUNDLED_VERSION,
  PACKAGE_NAME,
  PACKAGE_SPEC,
  hostHermesCandidates,
  detectHostHermes,
  getHermesMetadata,
  assertHermesSafe
};
