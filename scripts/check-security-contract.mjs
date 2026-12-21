import { readFile, readdir } from 'node:fs/promises';

const read = (file) => readFile(file, 'utf8');
const requireMatch = (text, pattern, message) => {
  if (!pattern.test(text)) throw new Error(message);
};

requireMatch(await read('checkout/companion.mjs'), /chromium\.launch\(\{\s*headless,\s*chromiumSandbox:true/, 'The checkout companion must explicitly enable the Chromium sandbox.');

const [backend, dockerfile, compose, windowsInstaller, macInstaller, linuxInstaller, dependabot, securityWorkflow] = await Promise.all([
  read('backend/src/index.ts'),
  read('Dockerfile'),
  read('docker-compose.yml'),
  read('deploy/install-windows-service.ps1'),
  read('deploy/install-macos-service.sh'),
  read('deploy/install-linux-service.sh'),
  read('.github/dependabot.yml'),
  read('.github/workflows/security.yml'),
]);

requireMatch(backend, /const PASSWORD_HASH_VERSION = 'scrypt-v2';/, 'Current owner-password hashes must use the versioned scrypt-v2 profile.');
requireMatch(backend, /'scrypt-v1':.*p: 1[\s\S]*'scrypt-v2':.*p: 5/, 'Owner-password verification must retain legacy scrypt-v1 support and use the stronger scrypt-v2 profile.');
requireMatch(backend, /function validatedRequestHost\([\s\S]*Request host is not allowed\./, 'HTTP requests must pass strict Host validation before routing.');
if (backend.includes('ALLOW_INSECURE_REMOTE') || backend.includes('environment defaults are active')) throw new Error('Unsafe binding overrides and configuration fallback must not return.');
requireMatch(backend, /activity_at[\s\S]*reauthenticationRequired/, 'Session activity and sensitive-action verification must remain server enforced.');
for (const file of ['deploy/update-windows.ps1','deploy/update-mac-linux.sh','deploy/update-docker.sh']) {
  const helper = await read(file);
  for (const text of ['attestation verify','--bundle','--repo alexphillips-dev/GearBeacon','--signer-workflow','--source-ref','--source-digest']) {
    if (!helper.includes(text)) throw new Error(`${file} must preserve provenance constraint ${text}.`);
  }
}
for (const setting of ['server.headersTimeout = 15_000;', 'server.requestTimeout = 30_000;', 'server.timeout = 120_000;', 'server.keepAliveTimeout = 5_000;', 'server.maxHeadersCount = 64;', 'server.maxRequestsPerSocket = 100;']) {
  if (!backend.includes(setting)) throw new Error(`Missing bounded HTTP server setting: ${setting}`);
}

if (/COPY --chown=node:node/.test(dockerfile) || !/COPY --chown=root:root backend\/dist/.test(dockerfile) || !/^USER node$/m.test(dockerfile)) {
  throw new Error('Container application files must be root-owned while the process remains unprivileged.');
}
const upgradedContainerPackages = new Set((dockerfile.match(/^RUN apk upgrade --no-cache ([^\r\n\\]+)/m)?.[1] || '').trim().split(/\s+/));
for (const name of ['busybox', 'busybox-binsh', 'ssl_client', 'libcrypto3', 'libssl3', 'musl', 'musl-utils', 'zlib']) {
  if (!upgradedContainerPackages.has(name)) throw new Error(`Container builds must install Alpine security updates for ${name}.`);
}
for (const pattern of [/read_only:\s*true/, /cap_drop:\s*\r?\n\s*- ALL/, /no-new-privileges:true/, /pids_limit:\s*256/, /\/tmp:rw,nosuid,nodev,noexec/]) {
  requireMatch(compose, pattern, 'Compose must keep the read-only, capability-free, no-new-privileges runtime contract.');
}

requireMatch(windowsInstaller, /NT AUTHORITY\\LOCAL SERVICE[\s\S]*-RunLevel Limited/, 'Windows service installation must use limited LocalService rather than SYSTEM.');
requireMatch(windowsInstaller, /\*S-1-5-19:\(OI\)\(CI\)F/, 'Windows LocalService must have access only to the protected data directory.');
requireMatch(macInstaller, /<key>UserName<\/key><string>\$SERVICE_USER<\/string>/, 'macOS LaunchDaemon must use the dedicated GearBeacon service account.');
requireMatch(macInstaller, /chown -R root:wheel "\$INSTALL_DIR"/, 'macOS application files must remain root-owned.');
requireMatch(linuxInstaller, /User=gearbeacon[\s\S]*CapabilityBoundingSet=[\s\S]*ProtectSystem=strict/, 'Linux service must use the unprivileged account with an empty capability set and read-only system paths.');
requireMatch(linuxInstaller, /chown -R root:root \/opt\/gearbeacon/, 'Linux application files must remain root-owned.');

const devTargets = dependabot.match(/target-branch:\s*dev/g) || [];
const dependencyUpdates = dependabot.split(/\r?\n  - package-ecosystem:/).slice(1);
if (dependencyUpdates.length !== 4 || devTargets.length !== dependencyUpdates.length || dependencyUpdates.some(section=>!/^\s+target-branch:\s*dev\s*$/m.test(section))) throw new Error('Every Dependabot ecosystem must target the development branch.');
if (!dependencyUpdates.some(section=>/^\s*npm\s*\r?\n/.test(section) && /^\s+directory:\s*\/checkout\s*$/m.test(section))) throw new Error('The optional checkout companion must receive dependency updates.');
const actionsUpdates = dependabot.split(/\r?\n  - package-ecosystem:/).find((section) => /^\s*github-actions\s*\r?\n/.test(section)) || '';
requireMatch(actionsUpdates, /    groups:\s*\r?\n      codeql:\s*\r?\n        patterns:\s*\r?\n          - ['"]github\/codeql-action\/\*['"]/, 'Dependabot must group CodeQL actions so initialization, analysis, and SARIF upload update together.');
requireMatch(securityWorkflow, /repository-secret-scan:[\s\S]*scan-type:\s*fs[\s\S]*scanners:\s*secret[\s\S]*exit-code:\s*'1'/, 'Security CI must fail closed on repository filesystem secret findings.');
const securityCodeqlActions = [...securityWorkflow.matchAll(/^\s*(?:-\s+)?uses:\s*github\/codeql-action\/([^@\s]+)@/gm)].map((match) => match[1]);
for (const action of ['init', 'analyze', 'upload-sarif']) {
  if (securityCodeqlActions.filter((name) => name === action).length !== 1) {
    throw new Error(`Security CI must contain exactly one active CodeQL ${action} action.`);
  }
}

const workflowFiles = (await readdir('.github/workflows')).filter((file) => /\.ya?ml$/i.test(file));
const codeqlRevisions = new Set();
for (const file of workflowFiles) {
  const workflow = await read(`.github/workflows/${file}`);
  for (const match of workflow.matchAll(/\buses:\s*([^\s#]+)/g)) {
    const reference = match[1];
    if (reference.startsWith('./')) continue;
    const revision = reference.split('@')[1] || '';
    if (!/^[a-f0-9]{40}$/i.test(revision)) throw new Error(`${file} contains an action that is not pinned to a full commit SHA: ${reference}`);
    if (reference.startsWith('github/codeql-action/')) codeqlRevisions.add(revision.toLowerCase());
  }
}
if (codeqlRevisions.size !== 1) throw new Error('CodeQL actions must use the same commit SHA. Update initialization, analysis, and SARIF upload together.');

console.log('Security hardening contract OK.');
