/**
 * Sets up Playwright Chromium for the hosted browser smoke check.
 * Run directly: npm run smoke:hosted:setup
 *
 * On Linux, if Chromium needs system libraries, this script downloads and
 * extracts them into the user cache. It needs no administrator account.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(root, 'node_modules', 'playwright', 'cli.js');

const LEGACY_PACKAGES = [
  'libasound2',
  'libatk-bridge2.0-0',
  'libatk1.0-0',
  'libatspi2.0-0',
  'libcairo2',
  'libcups2',
  'libdbus-1-3',
  'libdrm2',
  'libgbm1',
  'libglib2.0-0',
  'libnspr4',
  'libnss3',
  'libpango-1.0-0',
  'libx11-6',
  'libxcb1',
  'libxcomposite1',
  'libxdamage1',
  'libxext6',
  'libxfixes3',
  'libxkbcommon0',
  'libxrandr2',
];

const T64_NAMES = {
  'libasound2': 'libasound2t64',
  'libatk-bridge2.0-0': 'libatk-bridge2.0-0t64',
  'libatk1.0-0': 'libatk1.0-0t64',
  'libatspi2.0-0': 'libatspi2.0-0t64',
  'libcups2': 'libcups2t64',
  'libglib2.0-0': 'libglib2.0-0t64',
};

const CHROMIUM_PACKAGES = {
  'ubuntu:24.04': LEGACY_PACKAGES.map((name) => T64_NAMES[name] || name),
  'ubuntu:22.04': [...LEGACY_PACKAGES, 'libwayland-client0'],
  'debian:12': LEGACY_PACKAGES,
};

const FONT_PACKAGES = ['fontconfig-config', 'libfontconfig1', 'libfreetype6', 'fonts-liberation'];

function chromiumLibsDir() {
  const cacheRoot = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(cacheRoot, 'clutch-chromium-libs');
}

/** Returns the environment that lets Chromium use the user-cached libraries. */
export function chromiumLaunchEnv() {
  const env = { ...process.env };
  const cacheDir = chromiumLibsDir();
  const rootDir = path.join(cacheDir, 'root');
  if (!existsSync(rootDir)) return env;
  const libDirs = [
    process.arch === 'arm64' ? 'usr/lib/aarch64-linux-gnu' : 'usr/lib/x86_64-linux-gnu',
    process.arch === 'arm64' ? 'lib/aarch64-linux-gnu' : 'lib/x86_64-linux-gnu',
    'usr/lib',
    'lib',
  ]
    .map((dir) => path.join(rootDir, dir))
    .filter((dir) => existsSync(dir));
  if (libDirs.length > 0) {
    env.LD_LIBRARY_PATH = [...libDirs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':');
  }
  const fontConfig = path.join(cacheDir, 'fontconfig', 'fonts.conf');
  if (existsSync(fontConfig)) {
    env.FONTCONFIG_FILE = fontConfig;
    env.FONTCONFIG_PATH = path.dirname(fontConfig);
  }
  return env;
}

/** Launches headless Chromium with the user-cached libraries. */
export function launchHeadlessChromium() {
  return chromium.launch({ headless: true, env: chromiumLaunchEnv() });
}

function firstLine(value) {
  return String(value || '').split('\n')[0];
}

function lastLines(value, count = 4) {
  return String(value || '')
    .trim()
    .split('\n')
    .filter(Boolean)
    .slice(-count)
    .join(' | ');
}

function runCommand(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}

function runPlaywright(args, log) {
  const result = runCommand(process.execPath, [cli, ...args], { stdio: 'inherit' });
  if (result.status !== 0) log(`Playwright command failed: ${args.join(' ')}`);
  return result.status === 0;
}

async function tryLaunch() {
  try {
    const browser = await launchHeadlessChromium();
    await browser.close();
    return { ok: true };
  } catch (error) {
    return { ok: false, message: String(error?.message || error) };
  }
}

function readOsRelease() {
  try {
    const values = {};
    for (const line of readFileSync('/etc/os-release', 'utf8').split(/\r?\n/)) {
      const match = /^([A-Z_]+)=(.*)$/.exec(line);
      if (match) values[match[1]] = match[2].replace(/^"|"$/g, '');
    }
    return values;
  } catch {
    return {};
  }
}

function aptSources() {
  for (const candidate of [
    '/etc/apt/sources.list.d/ubuntu.sources',
    '/etc/apt/sources.list.d/debian.sources',
    '/etc/apt/sources.list',
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function escapeXml(value) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Downloads and extracts Chromium's Linux libraries into the user cache. */
function installLinuxLibraries(log) {
  const osRelease = readOsRelease();
  const key = `${(osRelease.ID || '').toLowerCase()}:${osRelease.VERSION_ID || ''}`;
  const packages = CHROMIUM_PACKAGES[key];
  const sourceList = aptSources();
  if (!packages || !sourceList) {
    log(`No user-space library setup for this Linux version (${key || 'unknown'}).`);
    return false;
  }
  if (!runCommand('apt-get', ['--version']).stdout || !runCommand('dpkg-deb', ['--version']).stdout) {
    log('This setup needs apt-get and dpkg-deb.');
    return false;
  }

  const cacheDir = chromiumLibsDir();
  const rootDir = path.join(cacheDir, 'root');
  const rootTemp = path.join(cacheDir, 'root.tmp');
  const fontDir = path.join(cacheDir, 'fontconfig');
  const fontTemp = path.join(cacheDir, 'fontconfig.tmp');
  const fontCache = path.join(cacheDir, 'fontcache');
  const aptWork = path.join(cacheDir, 'apt-work');
  const archives = path.join(aptWork, 'cache', 'archives');
  const stateDir = path.join(aptWork, 'state');
  const listDir = path.join(aptWork, 'lists');
  const dpkgDir = path.join(aptWork, 'dpkg');
  const aptBase = [
    '-o',
    `Dir::State=${stateDir}`,
    '-o',
    `Dir::State::lists=${listDir}`,
    '-o',
    `Dir::State::status=${path.join(dpkgDir, 'status')}`,
    '-o',
    `Dir::Cache=${path.join(aptWork, 'cache')}`,
    '-o',
    `Dir::Cache::archives=${archives}`,
    '-o',
    `Dir::Etc::sourcelist=${sourceList}`,
    '-o',
    'Dir::Etc::sourceparts=/dev/null',
    '-o',
    'Dir::Etc::trusted=/etc/apt/trusted.gpg',
    '-o',
    'Dir::Etc::trustedparts=/etc/apt/trusted.gpg.d',
    '-o',
    'Debug::NoLocking=1',
    '-o',
    'APT::Sandbox::User=root',
  ];

  log(`Installing Chromium Linux libraries into ${cacheDir} (no admin rights needed)...`);
  try {
    rmSync(rootTemp, { recursive: true, force: true });
    rmSync(fontTemp, { recursive: true, force: true });
    rmSync(aptWork, { recursive: true, force: true });
    for (const dir of [
      archives,
      path.join(archives, 'partial'),
      listDir,
      path.join(listDir, 'partial'),
      dpkgDir,
      fontTemp,
      fontCache,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(path.join(dpkgDir, 'status'), '');

    const update = runCommand('apt-get', [...aptBase, 'update']);
    if (update.status !== 0) {
      throw new Error(`apt-get update failed: ${lastLines(update.stderr || update.stdout || update.error?.message)}`);
    }
    const install = runCommand('apt-get', [
      ...aptBase,
      '-o',
      'APT::Get::Download-Only=true',
      '-o',
      'APT::Install-Recommends=false',
      '-y',
      'install',
      ...packages,
      ...FONT_PACKAGES,
    ]);
    if (install.status !== 0) {
      throw new Error(`apt-get download failed: ${lastLines(install.stderr || install.stdout || install.error?.message)}`);
    }

    const debs = readdirSync(archives)
      .filter((name) => name.endsWith('.deb'))
      .sort();
    if (debs.length === 0) throw new Error('apt-get downloaded no packages.');
    mkdirSync(rootTemp, { recursive: true });
    for (const deb of debs) {
      const extract = runCommand('dpkg-deb', ['-x', path.join(archives, deb), rootTemp]);
      if (extract.status !== 0) {
        throw new Error(`Could not extract ${deb}: ${lastLines(extract.stderr || extract.error?.message)}`);
      }
    }

    const fontsConf = [
      '<?xml version="1.0"?>',
      '<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">',
      '<fontconfig>',
      `  <dir>${escapeXml(path.join(rootDir, 'usr', 'share', 'fonts'))}</dir>`,
      `  <cachedir>${escapeXml(fontCache)}</cachedir>`,
      '</fontconfig>',
      '',
    ].join('\n');
    writeFileSync(path.join(fontTemp, 'fonts.conf'), fontsConf);

    rmSync(rootDir, { recursive: true, force: true });
    renameSync(rootTemp, rootDir);
    rmSync(fontDir, { recursive: true, force: true });
    renameSync(fontTemp, fontDir);
    return true;
  } catch (error) {
    rmSync(rootTemp, { recursive: true, force: true });
    rmSync(fontTemp, { recursive: true, force: true });
    log(error instanceof Error ? error.message : String(error));
    return false;
  } finally {
    rmSync(aptWork, { recursive: true, force: true });
  }
}

/** Ensures Playwright Chromium can start on this machine. */
export async function ensureHostedBrowser({ log = console.log } = {}) {
  log('Installing Playwright Chromium...');
  if (!runPlaywright(['install', 'chromium'], log)) {
    throw new Error('Could not install Chromium. Check your network and try again.');
  }

  let launch = await tryLaunch();
  if (launch.ok) {
    log('Chromium is ready.');
    return;
  }

  if (process.platform === 'linux' && installLinuxLibraries(log)) {
    launch = await tryLaunch();
  }

  if (launch.ok) {
    log('Chromium is ready.');
    return;
  }
  throw new Error(`Chromium is installed, but it cannot start. ${firstLine(launch.message)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await ensureHostedBrowser();
    console.log('Run "npm run smoke:hosted" to check the hosted preview.');
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
