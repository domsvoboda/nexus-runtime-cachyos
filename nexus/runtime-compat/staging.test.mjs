import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { buildCompatibility } from './build.mjs';
import { fileURLToPath } from 'node:url';
let root, components, loader, sdk, gdkSdk;
const source = path.dirname(fileURLToPath(import.meta.url));
before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-pgs-test-'));
  components = path.join(root, 'components');
  await buildCompatibility(components);
  const files = path.join(root, 'files');
  await fs.mkdir(path.join(files, 'bin'), { recursive: true });
  await fs.mkdir(path.join(files, 'share/xodus-nexus/compat'), { recursive: true });
  loader = path.join(files, 'bin/wine');
  await fs.copyFile(path.join(components, 'wine-launcher'), loader);
  await fs.copyFile(path.join(components, 'PlayFabGameSave.dll'), path.join(files, 'share/xodus-nexus/compat/PlayFabGameSave.dll'));
  await fs.copyFile(path.join(components, 'PlayFabGameSave.GDK.dll'), path.join(files, 'share/xodus-nexus/compat/PlayFabGameSave.GDK.dll'));
  await fs.copyFile(path.join(components, 'gaming-services-version.exe'), path.join(files, 'share/xodus-nexus/compat/gaming-services-version.exe'));
  await fs.writeFile(path.join(files, 'bin/wine.nexus-original'),
    '#!/bin/sh\nprintf "%s\\n%s\\n%s\\n" "$WINE_DLL_FILE_MAP" "$WINE_EXE_FILE_MAP" "$WINEDLLOVERRIDES"\nexit 23\n', { mode: 0o755 });
  const definition = await fs.readFile(path.join(source, 'playfab-save-folder.def'), 'utf8');
  const fakeDef = definition.replace(/^(PF\w+)(?:=\S+)? @(\d+)$/gm,
    (_, name, ordinal) => `${name}${name === 'PFGameSaveFilesInitialize' ? '' : '=probe_stub'} @${ordinal}`);
  await fs.writeFile(path.join(root, 'fixture.def'), fakeDef);
  sdk = path.join(root, 'owner-sdk.dll');
  gdkSdk = path.join(root, 'owner-gdk-sdk.dll');
  const gdkDef = fakeDef.replace(/ @(\d+)$/gm, (_, n) => ` @${+n > 18 ? +n + 1 : n}`)
    .replace('PFGameSaveFilesSetForceNullPendingManifestForDebug=',
      'PFGameSaveFilesSetForceInprocForDebug=probe_stub @19\nPFGameSaveFilesSetForceNullPendingManifestForDebug=');
  await fs.writeFile(path.join(root, 'gdk.def'), gdkDef);
  execFileSync('x86_64-w64-mingw32-gcc', ['-shared', '-O2', '-DPROBE_SDK',
    path.join(source, '../runtime-tests/playfab-folder-probe.c'), path.join(root, 'gdk.def'), '-o', gdkSdk],
    { env: { ...process.env, LD_LIBRARY_PATH: '', LD_PRELOAD: '' }, stdio: 'pipe' });
  execFileSync('x86_64-w64-mingw32-gcc', ['-shared', '-O2', '-DPROBE_SDK',
    path.join(source, '../runtime-tests/playfab-folder-probe.c'), path.join(root, 'fixture.def'), '-o', sdk],
    { env: { ...process.env, LD_LIBRARY_PATH: '', LD_PRELOAD: '' }, stdio: 'pipe' });
});
after(async () => { if (root) await fs.rm(root, { recursive: true, force: true }); });
async function fixture(prefix = '.xodus-chain-', name = 'PlayFabGameSave.dll', owner = sdk) {
  const view = await fs.mkdtemp(path.join(root, prefix));
  const exe = path.join(view, 'Entry.exe');
  await fs.writeFile(exe, 'materialized test executable');
  await fs.symlink(owner, path.join(view, name));
  const nt = file => `\\??\\Z:${file.replaceAll('/', '\\')}`;
  const other = '42:unrelated.dll';
  const env = { ...process.env, LD_LIBRARY_PATH: '', LD_PRELOAD: '',
    NEXUS_GAMING_SERVICES_VERSION_OVERRIDE: '0',
    WINE_DLL_FILE_MAP: `${other}|3:${nt(path.join(view, name))}`,
    WINE_EXE_FILE_MAP: `42:unrelated.exe|3:${path.join(view, name)}`,
    WINEDLLOVERRIDES: 'winhttp=b' };
  const run = (changes = {}, args = [exe], extraFds = []) => spawnSync(loader, args,
    { env: { ...env, ...changes }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', awaitFd.fd, ...extraFds] });
  const awaitFd = await fs.open(owner, 'r');
  return { view, exe, env, run, close: () => awaitFd.close() };
}
test('GDK staging isolates its original, filters maps and supports a second launch', async () => {
  const name = 'PlayFabGameSave.GDK.dll';
  const f = await fixture(undefined, name, gdkSdk);
  try {
    const bytes = await fs.readFile(gdkSdk);
    for (let i = 0; i < 2; i++) {
      const result = f.run({}, [`Z:${f.exe.replaceAll('/', '\\')}`]);
      assert.equal(result.status, 23, result.stderr);
      assert.deepEqual(result.stdout.trimEnd().split('\n'), ['42:unrelated.dll', '42:unrelated.exe',
        'winhttp=b;playfabgamesave.gdk=n;nexus_pgs_gdk_native=n']);
      assert.deepEqual(await fs.readFile(path.join(f.view, name)), await fs.readFile(path.join(components, name)));
      assert.deepEqual(await fs.readFile(path.join(f.view, 'nexus_pgs_gdk_native.dll')), bytes);
      assert.deepEqual(await fs.readFile(gdkSdk), bytes);
    }
  } finally { await f.close(); }
});
test('mixed tree stages only legacy and preserves the mapped GDK entry and original bytes', async () => {
  const name = 'playfabgamesave.gdk.dll';
  const f = await fixture(undefined, name, gdkSdk);
  const legacyFd = await fs.open(sdk, 'r');
  try {
    const subdir = path.join(f.view, 'legacy');
    await fs.mkdir(subdir);
    const legacy = path.join(subdir, 'PlayFabGameSave.dll');
    await fs.writeFile(legacy, 'materialized placeholder; actual SDK comes from fd 4');
    const maps = { WINE_DLL_FILE_MAP: `${f.env.WINE_DLL_FILE_MAP}|4:\\??\\Z:${legacy.replaceAll('/', '\\')}`,
      WINE_EXE_FILE_MAP: `${f.env.WINE_EXE_FILE_MAP}|4:${legacy}` };
    const before = await fs.readFile(gdkSdk);
    for (let i = 0; i < 2; i++) {
      const result = f.run(maps, [`Z:${f.exe.replaceAll('/', '\\')}`], [legacyFd.fd]);
      assert.equal(result.status, 23, result.stderr);
      assert.match(result.stderr, /mixed PlayFab SDKs; staging legacy only/);
      assert.deepEqual(result.stdout.trimEnd().split('\n'), [f.env.WINE_DLL_FILE_MAP, f.env.WINE_EXE_FILE_MAP,
        'winhttp=b;playfabgamesave=n;nexus_pgs_native=n']);
      assert.equal(await fs.readlink(path.join(f.view, name)), gdkSdk);
      assert.deepEqual(await fs.readFile(gdkSdk), before);
      await assert.rejects(fs.access(path.join(f.view, 'nexus_pgs_gdk_native.dll')), {code: 'ENOENT'});
      assert.deepEqual(await fs.readFile(path.join(subdir, 'PlayFabGameSave.dll')), await fs.readFile(path.join(components, 'PlayFabGameSave.dll')));
      assert.deepEqual(await fs.readFile(path.join(subdir, 'nexus_pgs_native.dll')), await fs.readFile(sdk));
    }
  } finally { await legacyFd.close(); await f.close(); }
});
test('a mixed view already exposing a GDK adapter refuses launch before staging legacy', async () => {
  const f = await fixture();
  try {
    const name = 'PlayFabGameSave.GDK.dll';
    await fs.symlink(path.join(components, name), path.join(f.view, name));
    await fs.symlink(gdkSdk, path.join(f.view, 'nexus_pgs_gdk_native.dll'));
    const result = f.run();
    assert.equal(result.status, 70, result.stderr);
    assert.match(result.stderr, /refusing dual adapters/);
    assert.equal(result.stdout, '');
    assert.equal(await fs.readlink(path.join(f.view, 'PlayFabGameSave.dll')), sdk);
    await assert.rejects(fs.access(path.join(f.view, 'nexus_pgs_native.dll')), {code: 'ENOENT'});
    assert.equal(await fs.readlink(path.join(f.view, name)), path.join(components, name));
  } finally { await f.close(); }
});
test('a mismatched sibling ABI never suppresses the supported family', async () => {
  for (const gdk of [false, true]) {
    const names = ['PlayFabGameSave.dll', 'PlayFabGameSave.GDK.dll'];
    const aliases = ['nexus_pgs_native.dll', 'nexus_pgs_gdk_native.dll'];
    const owner = gdk ? gdkSdk : sdk;
    const f = await fixture(undefined, names[+gdk], owner);
    try {
      await fs.symlink(owner, path.join(f.view, names[+!gdk]));
      const result = f.run({}, [`Z:${f.exe}`]);
      assert.equal(result.status, 23, result.stderr);
      assert.match(result.stderr, /unsupported PlayFab SDK export contract/);
      assert.doesNotMatch(result.stderr, /mixed PlayFab SDKs/);
      assert.deepEqual(result.stdout.trimEnd().split('\n'), ['42:unrelated.dll', '42:unrelated.exe',
        `winhttp=b;${gdk ? 'playfabgamesave.gdk=n;nexus_pgs_gdk_native=n' : 'playfabgamesave=n;nexus_pgs_native=n'}`]);
      assert.deepEqual(await fs.readFile(path.join(f.view, aliases[+gdk])), await fs.readFile(owner));
      assert.equal(await fs.readlink(path.join(f.view, names[+!gdk])), owner);
      await assert.rejects(fs.access(path.join(f.view, aliases[+!gdk])), {code: 'ENOENT'});
    } finally { await f.close(); }
  }
});
test('mapped SDKs in a linked package directory are inspected but never staged through the directory link', async () => {
  for (const selectedGdk of [false, true]) {
    const name = selectedGdk ? 'PlayFabGameSave.GDK.dll' : 'PlayFabGameSave.dll';
    const other = selectedGdk ? 'PlayFabGameSave.dll' : 'PlayFabGameSave.GDK.dll';
    const original = selectedGdk ? gdkSdk : sdk;
    const otherSdk = selectedGdk ? sdk : gdkSdk;
    const alias = selectedGdk ? 'nexus_pgs_gdk_native.dll' : 'nexus_pgs_native.dll';
    const otherAlias = selectedGdk ? 'nexus_pgs_native.dll' : 'nexus_pgs_gdk_native.dll';
    const f = await fixture(undefined, name, original);
    try {
      const pkg = await fs.mkdtemp(path.join(root, 'package-'));
      const mirror = path.join(f.view, 'optional');
      await fs.symlink(pkg, mirror);
      await fs.symlink(otherSdk, path.join(pkg, otherAlias));
      const entries = [path.join(pkg, other), path.join(mirror, other)];
      const dllEntries = entries.map(file => `4:\\??\\Z:${file.replaceAll('/', '\\')}`).join('|');
      const exeEntries = entries.map(file => `4:${file}`).join('|');
      const maps = {WINE_DLL_FILE_MAP: `${f.env.WINE_DLL_FILE_MAP}|${dllEntries}`,
        WINE_EXE_FILE_MAP: `${f.env.WINE_EXE_FILE_MAP}|${exeEntries}`};
      // The active adapter must refuse before any writes. A genuine original
      // under the very same mapped SDK name must not veto the stageable SDK.
      for (const active of [true, false]) {
        const bytes = await fs.readFile(active ? path.join(components, other) : otherSdk);
        await fs.writeFile(entries[0], bytes);
        const fd = await fs.open(entries[0], 'r');
        try {
          const result = f.run(maps, [`Z:${f.exe}`], [fd.fd]);
          assert.equal(result.status, active ? 70 : 23, result.stderr);
          if (active) {
            assert.equal(result.stdout, '');
            assert.match(result.stderr, /refusing dual adapters/);
            assert.equal(await fs.readlink(path.join(f.view, name)), original);
            await assert.rejects(fs.access(path.join(f.view, alias)), {code: 'ENOENT'});
          } else {
            assert.deepEqual(result.stdout.trimEnd().split('\n'), [`42:unrelated.dll|${dllEntries}`,
              `42:unrelated.exe|${exeEntries}`, `winhttp=b;${selectedGdk ? 'playfabgamesave.gdk=n;nexus_pgs_gdk_native=n' : 'playfabgamesave=n;nexus_pgs_native=n'}`]);
            assert.deepEqual(await fs.readFile(path.join(f.view, alias)), await fs.readFile(original));
          }
          assert.equal(await fs.readlink(mirror), pkg);
          assert.equal(await fs.readlink(path.join(pkg, otherAlias)), otherSdk);
          assert.deepEqual(await fs.readFile(entries[0]), bytes);
        } finally { await fd.close(); }
      }
    } finally { await f.close(); }
  }
});
test('case variants cannot claim the same native alias in one directory', async () => {
  const f = await fixture();
  try {
    const names = ['PlayFabGameSave.dll', 'playfabgamesave.dll'];
    await fs.symlink(sdk, path.join(f.view, names[1]));
    const result = f.run();
    assert.equal(result.status, 70, result.stderr);
    assert.equal(result.stdout, '');
    for (const n of names) assert.equal(await fs.readlink(path.join(f.view, n)), sdk);
    await assert.rejects(fs.access(path.join(f.view, 'nexus_pgs_native.dll')), {code: 'ENOENT'});
  } finally { await f.close(); }
});
test('65 SDKs fail before the first replacement, while exactly 64 can be staged', async () => {
  const f = await fixture();
  const name = 'PlayFabGameSave.dll', alias = 'nexus_pgs_native.dll';
  const dirs = [f.view];
  try {
    for (let i = 1; i < 65; i++) {
      const sub = path.join(f.view, `pkg-${i}`);
      await fs.mkdir(sub);
      await fs.symlink(sdk, path.join(sub, name));
      dirs.push(sub);
    }
    const overflow = f.run();
    assert.equal(overflow.status, 70, overflow.stderr);
    assert.equal(overflow.stdout, '');
    for (const dir of dirs) {
      assert.equal(await fs.readlink(path.join(dir, name)), sdk);
      await assert.rejects(fs.access(path.join(dir, alias)), {code: 'ENOENT'});
    }
    await fs.unlink(path.join(dirs.pop(), name));
    const accepted = f.run({NEXUS_BOOTSTRAP_DIAGNOSTICS: '1'});
    assert.equal(accepted.status, 23, accepted.stderr);
    assert.match(accepted.stderr, /NEXUS_BOOTSTRAP sdk=64 /);
    const bytes = await fs.readFile(sdk);
    for (const dir of dirs) assert.deepEqual(await fs.readFile(path.join(dir, alias)), bytes);
  } finally { await f.close(); }
});
test('mismatched PlayFab name and ABI leave SDK and maps untouched', async () => {
  for (const [name, owner] of [['PlayFabGameSave.GDK.dll', sdk], ['PlayFabGameSave.dll', gdkSdk]]) {
    const f = await fixture(undefined, name, owner);
    try {
      const result = f.run();
      assert.equal(result.status, 23, result.stderr);
      assert.equal(await fs.readlink(path.join(f.view, name)), owner);
      assert.equal(result.stdout.split('\n')[0], f.env.WINE_DLL_FILE_MAP);
    } finally { await f.close(); }
  }
});
async function stagingFixture(prefix = '.xodus-chain-') {
  const f = await fixture(prefix);
  const installed = await fs.mkdtemp(path.join(root, 'installed-'));
  await fs.writeFile(path.join(installed, 'appxmanifest.xml'), 'original manifest fixture');
  await fs.writeFile(path.join(installed, '.xodus-streaming.msixvc'), 'original signed container fixture');
  await fs.symlink(path.join(installed, 'appxmanifest.xml'), path.join(f.view, 'appxmanifest.xml'));
  const compat = path.join(path.dirname(loader), '../share/xodus-nexus/compat/package-registration.exe');
  await fs.writeFile(compat, 'registrar fixture, executed by mock loader only');
  return { ...f, installed, compat };
}
async function stageLoader() {
  const original = path.join(path.dirname(loader), 'wine.nexus-original');
  const bytes = await fs.readFile(original);
  await fs.writeFile(original, `#!/bin/sh
case "$1" in
  */gaming-services-version.exe)
    test -z "$WINE_DLL_FILE_MAP" && test -z "$WINE_EXE_FILE_MAP" && test -z "$XODUS_SOCKET" && test -z "$XODUS_BRIDGE_KEY" && test -z "$XODUS_BRIDGE_PORT" || exit 72
    printf 'stage:version\\n'
    exit 0 ;;
  */.nexus-package-registration-*.exe)
    test -z "$WINE_DLL_FILE_MAP" && test -z "$WINE_EXE_FILE_MAP" && test -z "$XODUS_SOCKET" && test -z "$XODUS_BRIDGE_KEY" && test -z "$XODUS_BRIDGE_PORT" || exit 72
    printf 'stage:registration\\n'
    exit 0 ;;
  *)
    printf 'stage:game\\n'
    printf 'argv:%s\\n' "$@"
    printf 'map:%s\\n' "$WINE_DLL_FILE_MAP"
    printf 'exemap:%s\\n' "$WINE_EXE_FILE_MAP"
    printf 'overrides:%s\\n' "$WINEDLLOVERRIDES"
    if [ -e /proc/self/fd/3 ]; then printf 'fd3:present\\n'; else printf 'fd3:missing\\n'; fi
    exit 23 ;;
esac
`, { mode: 0o755 });
  return () => fs.writeFile(original, bytes);
}
async function assertAllStages(argumentFor, prefix) {
  const f = await stagingFixture(prefix);
  const restore = await stageLoader();
  try {
    const argument = argumentFor(f);
    const result = f.run({
      NEXUS_GAMING_SERVICES_VERSION_OVERRIDE: undefined,
      WINEPREFIX: f.view,
      XODUS_BRIDGE_KEY: 'synthetic-only',
    }, [argument, 'arg with space', 'nonASCII-ěščř']);
    assert.equal(result.status, 23, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split('\n'), [
      'stage:registration',
      'stage:version',
      'stage:game',
      `argv:${argument}`,
      'argv:arg with space',
      'argv:nonASCII-ěščř',
      'map:42:unrelated.dll',
      'exemap:42:unrelated.exe',
      'overrides:winhttp=b;playfabgamesave=n;nexus_pgs_native=n',
      'fd3:present',
    ]);
    assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), false);
    assert.deepEqual(await fs.readFile(path.join(f.view, 'nexus_pgs_native.dll')), await fs.readFile(sdk));
    assert.equal(await fs.readFile(path.join(f.installed, 'appxmanifest.xml'), 'utf8'), 'original manifest fixture');
    assert.equal(await fs.readFile(path.join(f.installed, '.xodus-streaming.msixvc'), 'utf8'), 'original signed container fixture');
    assert.equal((await fs.readdir(f.view)).some(n => n.startsWith('.nexus-package-registration-')), false);
  } finally {
    await restore();
    await fs.rm(f.compat, { force: true });
    await f.close();
  }
}
test('stages exact SDK, preserves owner bytes, filters only replaced FD, preserves exit code', async () => {
  const f = await fixture();
  try {
    const beforeBytes = await fs.readFile(sdk);
    const result = f.run();
    assert.equal(result.status, 23, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split('\n'), ['42:unrelated.dll', '42:unrelated.exe', 'winhttp=b;playfabgamesave=n;nexus_pgs_native=n']);
    assert.deepEqual(await fs.readFile(sdk), beforeBytes);
    assert.deepEqual(await fs.readFile(path.join(f.view, 'nexus_pgs_native.dll')), beforeBytes);
    assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), false);
    assert.equal(f.run().status, 23, 'repeated staging is idempotent');
  } finally { await f.close(); }
});
test('every launch exports the current host name and overwrites a stale inherited label', async () => {
  const f = await fixture();
  const original = path.join(path.dirname(loader), 'wine.nexus-original');
  const bytes = await fs.readFile(original);
  const host = os.hostname();
  try {
    await fs.writeFile(original, '#!/bin/sh\nprintf "label:%s\\n" "$NEXUS_DEVICE_HOSTNAME"\nexit 23\n', { mode: 0o755 });
    for (const stale of ['stale-other-machine', undefined]) {
      const result = f.run({ NEXUS_DEVICE_HOSTNAME: stale });
      assert.equal(result.status, 23, result.stderr);
      assert.deepEqual(result.stdout.trimEnd().split('\n'), [`label:${host}`]);
    }
    assert.equal(f.run({ NEXUS_DEVICE_HOSTNAME: 'stale-other-machine' }, ['--version']).status, 23);
  } finally { await fs.writeFile(original, bytes); await f.close(); }
});
test('the launch label is refreshed from the host and never carried over stale', async () => {
  const f = await fixture();
  const original = path.join(path.dirname(loader), 'wine.nexus-original');
  const bytes = await fs.readFile(original);
  try {
    await fs.writeFile(original, '#!/bin/sh\nprintf "label:%s\\n" "${NEXUS_DEVICE_HOSTNAME-<unset>}"\nexit 23\n', { mode: 0o755 });
    const result = f.run({ NEXUS_DEVICE_HOSTNAME: 'stale-other-machine', NEXUS_GAMING_SERVICES_VERSION_OVERRIDE: '0' });
    assert.equal(result.status, 23, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split('\n'), ['label:' + os.hostname()]);
  } finally { await fs.writeFile(original, bytes); await f.close(); }
});
test('ordinary Wine arguments and opt-out do not change any files or maps', async () => {
  const f = await fixture();
  try {
    assert.equal(f.run({}, ['--version']).status, 23);
    assert.equal(f.run({ NEXUS_PLAYFAB_ADAPTER: '0' }).status, 23);
    assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), true);
    await assert.rejects(fs.access(path.join(f.view, 'nexus_pgs_native.dll')));
  } finally { await f.close(); }
});
test('other-user-writable or symlinked views are never modified', async () => {
  const f = await fixture();
  try {
    await fs.chmod(f.view, 0o775);
    assert.equal(f.run().status, 23);
    await fs.chmod(f.view, 0o700);
    const alias = path.join(root, '.xodus-chain-alias');
    await fs.symlink(f.view, alias);
    assert.equal(f.run({}, [path.join(alias, 'Entry.exe')]).status, 23);
    assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), true);
  } finally { await f.close(); }
});
test('malformed or different SDKs are left unchanged; existing alias is not overwritten', async () => {
  const f = await fixture();
  try {
    const unknown = path.join(root, 'unknown.dll');
    await fs.writeFile(unknown, 'not an SDK');
    const fd = await fs.open(unknown, 'r');
    try {
      const result = spawnSync(loader, [f.exe], { env: f.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', fd.fd] });
      assert.equal(result.status, 23);
      assert.match(result.stderr, /unsupported PlayFab/);
      assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), true);
    } finally { await fd.close(); }
    await fs.writeFile(path.join(f.view, 'nexus_pgs_native.dll'), 'owner collision');
    assert.equal(f.run().status, 70);
    assert.equal(await fs.readFile(path.join(f.view, 'nexus_pgs_native.dll'), 'utf8'), 'owner collision');
  } finally { await f.close(); }
});
test('version override requires explicit prefix and fails closed if bootstrap fails', async () => {
  const f = await fixture();
  try {
    assert.equal(f.run({ NEXUS_GAMING_SERVICES_VERSION_OVERRIDE: '1', WINEPREFIX: '' }).status, 70);
    const result = f.run({ NEXUS_GAMING_SERVICES_VERSION_OVERRIDE: '1', WINEPREFIX: f.view });
    assert.equal(result.status, 70, 'failed bootstrap must not start the game');
    assert.deepEqual(result.stdout.trimEnd().split('\n'), ['', '', 'winhttp=b'], 'bootstrap never inherits game maps');
    assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), true);
    assert.equal(f.run({ NEXUS_GAMING_SERVICES_VERSION_OVERRIDE: '1', WINEPREFIX: '' }, ['--version']).status, 23);
  } finally { await f.close(); }
});
test('version bootstrap is on by default, independent of SDK adapter, and preserves game maps', async () => {
  const f = await fixture();
  const original = path.join(path.dirname(loader), 'wine.nexus-original');
  const bytes = await fs.readFile(original);
  try {
    await fs.writeFile(original, '#!/bin/sh\nif [ "$2" = "apply" ]; then\n  test -z "$WINE_DLL_FILE_MAP" && test -z "$WINE_EXE_FILE_MAP" || exit 72\n  printf "bootstrap-ok\\n"\n  exit 0\nfi\nprintf "%s\\n%s\\n" "$WINE_DLL_FILE_MAP" "$WINE_EXE_FILE_MAP"\nexit 23\n');
    const result = f.run({ NEXUS_GAMING_SERVICES_VERSION_OVERRIDE: undefined, WINEPREFIX: f.view, NEXUS_PLAYFAB_ADAPTER: '0' });
    assert.equal(result.status, 23, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split('\n'), ['bootstrap-ok', f.env.WINE_DLL_FILE_MAP, f.env.WINE_EXE_FILE_MAP]);
    assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), true);
    const disabled = f.run({ NEXUS_GAMING_SERVICES_VERSION_OVERRIDE: '0', WINEPREFIX: '', NEXUS_PLAYFAB_ADAPTER: '0' });
    assert.equal(disabled.status, 23);
    assert.deepEqual(disabled.stdout.trimEnd().split('\n'), [f.env.WINE_DLL_FILE_MAP, f.env.WINE_EXE_FILE_MAP]);
  } finally { await fs.writeFile(original, bytes); await f.close(); }
});
test('backend default 0755 view is sealed before SDK staging', async () => {
  const f = await fixture();
  try {
    await fs.chmod(f.view, 0o755);
    const result = f.run({ NEXUS_BOOTSTRAP_DIAGNOSTICS: '1' });
    assert.equal(result.status, 23, result.stderr);
    assert.match(result.stderr, /NEXUS_BOOTSTRAP sdk=1 appLocal=0/);
    assert.equal((await fs.stat(f.view)).mode & 0o777, 0o700);
    assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), false);
  } finally { await f.close(); }
});

test('authenticated registration runs before target, clears maps only in child, removes its private helper', async () => {
  const f = await fixture();
  const original = path.join(path.dirname(loader), 'wine.nexus-original');
  const bytes = await fs.readFile(original);
  const installed = await fs.mkdtemp(path.join(root, 'installed-'));
  const compat = path.join(path.dirname(loader), '../share/xodus-nexus/compat/package-registration.exe');
  try {
    await fs.writeFile(path.join(installed, 'appxmanifest.xml'), 'original manifest fixture');
    await fs.writeFile(path.join(installed, '.xodus-streaming.msixvc'), 'original signed container fixture');
    await fs.symlink(path.join(installed, 'appxmanifest.xml'), path.join(f.view, 'appxmanifest.xml'));
    await fs.writeFile(compat, 'registrar fixture, executed by mock loader only');
    await fs.writeFile(original, '#!/bin/sh\nif [ "$2" = "register-normal" ]; then\n  test -z "$WINE_DLL_FILE_MAP" && test -z "$WINE_EXE_FILE_MAP" && test -z "$XODUS_BRIDGE_KEY" || exit 72\n  printf "registration-first\n"\n  exit 0\nfi\nprintf "%s\n" "$WINE_DLL_FILE_MAP"\nexit 23\n');
    const result = f.run({ WINEPREFIX: f.view, NEXUS_PLAYFAB_ADAPTER: '0', XODUS_BRIDGE_KEY: 'synthetic-only' });
    assert.equal(result.status, 23, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split('\n'), ['registration-first', f.env.WINE_DLL_FILE_MAP]);
    assert.equal((await fs.readdir(f.view)).some(n => n.startsWith('.nexus-package-registration-')), false);
    assert.equal(await fs.readFile(path.join(installed, 'appxmanifest.xml'), 'utf8'), 'original manifest fixture');
    assert.equal(await fs.readFile(path.join(installed, '.xodus-streaming.msixvc'), 'utf8'), 'original signed container fixture');
    await fs.writeFile(original, '#!/bin/sh\nif [ "$2" = "register-normal" ]; then exit 1; fi\nprintf "TARGET-MUST-NOT-RUN\n"\nexit 23\n');
    const rejected = f.run({ WINEPREFIX: f.view, NEXUS_PLAYFAB_ADAPTER: '0' });
    assert.equal(rejected.status, 70);
    assert.doesNotMatch(rejected.stdout, /TARGET-MUST-NOT-RUN/);
    assert.match(rejected.stderr, /authenticated package registration failed/);
    assert.equal((await fs.readdir(f.view)).some(n => n.startsWith('.nexus-package-registration-')), false);
    assert.equal(f.run({ WINEPREFIX: '', NEXUS_PLAYFAB_ADAPTER: '0' }).status, 70);
  } finally { await fs.writeFile(original, bytes); await fs.rm(compat, { force: true }); await f.close(); }
});


test('manual adapter and linked original are materialized only inside the private view', async () => {
  const f = await fixture();
  try {
    const originalBytes = await fs.readFile(sdk);
    await fs.unlink(path.join(f.view, 'PlayFabGameSave.dll'));
    await fs.symlink(path.join(components, 'PlayFabGameSave.dll'), path.join(f.view, 'PlayFabGameSave.dll'));
    await fs.symlink(sdk, path.join(f.view, 'nexus_pgs_native.dll'));
    const result = f.run({ WINE_DLL_FILE_MAP: '42:unrelated.dll', NEXUS_BOOTSTRAP_DIAGNOSTICS: '1' });
    assert.equal(result.status, 23, result.stderr);
    assert.match(result.stderr, /NEXUS_BOOTSTRAP sdk=1 appLocal=0/);
    assert.deepEqual(await fs.readFile(path.join(f.view, 'nexus_pgs_native.dll')), originalBytes);
    assert.equal((await fs.lstat(path.join(f.view, 'nexus_pgs_native.dll'))).isSymbolicLink(), false);
    assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), false);
    assert.deepEqual(await fs.readFile(sdk), originalBytes);
    assert.equal(f.run({ WINE_DLL_FILE_MAP: '42:unrelated.dll' }).status, 23);
  } finally { await f.close(); }
});
test('adapter without the original SDK fails before loader instead of aliasing itself', async () => {
  const f = await fixture();
  try {
    await fs.unlink(path.join(f.view, 'PlayFabGameSave.dll'));
    await fs.symlink(path.join(components, 'PlayFabGameSave.dll'), path.join(f.view, 'PlayFabGameSave.dll'));
    const result = f.run({ WINE_DLL_FILE_MAP: '42:unrelated.dll' });
    assert.equal(result.status, 70, result.stderr);
    assert.equal(result.stdout, '', 'target loader was never started');
    assert.match(result.stderr, /original PlayFab SDK/);
    await assert.rejects(fs.access(path.join(f.view, 'nexus_pgs_native.dll')));
    assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), true);
  } finally { await f.close(); }
});
test('an adapter can never be accepted as its own original SDK', async () => {
  const f = await fixture();
  try {
    await fs.unlink(path.join(f.view, 'PlayFabGameSave.dll'));
    const proxy = path.join(components, 'PlayFabGameSave.dll');
    await fs.copyFile(proxy, path.join(f.view, 'PlayFabGameSave.dll'));
    await fs.copyFile(proxy, path.join(f.view, 'nexus_pgs_native.dll'));
    const result = f.run({ WINE_DLL_FILE_MAP: '42:unrelated.dll' });
    assert.equal(result.status, 70, result.stderr);
    assert.equal(result.stdout, '');
  } finally { await f.close(); }
});


test('a previous adapter build is refreshed from the preserved original without a file map', async () => {
  const f = await fixture();
  try {
    const old = path.join(f.view, 'previous-adapter.dll');
    const proxyBytes = await fs.readFile(path.join(components, 'PlayFabGameSave.dll'));
    await fs.writeFile(old, Buffer.concat([proxyBytes, Buffer.from('previous build fixture')]));
    await fs.unlink(path.join(f.view, 'PlayFabGameSave.dll'));
    await fs.symlink(old, path.join(f.view, 'PlayFabGameSave.dll'));
    await fs.symlink(sdk, path.join(f.view, 'nexus_pgs_native.dll'));
    const result = f.run({ WINE_DLL_FILE_MAP: '42:unrelated.dll' });
    assert.equal(result.status, 23, result.stderr);
    assert.deepEqual(await fs.readFile(path.join(f.view, 'PlayFabGameSave.dll')), proxyBytes);
    assert.deepEqual(await fs.readFile(old), Buffer.concat([proxyBytes, Buffer.from('previous build fixture')]));
  } finally { await f.close(); }
});
test('a conflicting original SDK alias is retained and never selected over a different mapped SDK', async () => {
  const f = await fixture();
  try {
    const alias = path.join(f.view, 'nexus_pgs_native.dll');
    const conflicting = Buffer.concat([await fs.readFile(sdk), Buffer.from('different SDK fixture')]);
    await fs.writeFile(alias, conflicting);
    await fs.unlink(path.join(f.view, 'PlayFabGameSave.dll'));
    await fs.copyFile(path.join(components, 'PlayFabGameSave.dll'), path.join(f.view, 'PlayFabGameSave.dll'));
    const result = f.run();
    assert.equal(result.status, 70, result.stderr);
    assert.equal(result.stdout, '');
    assert.deepEqual(await fs.readFile(alias), conflicting);
  } finally { await f.close(); }
});
test('Z: host paths run registration, version and PlayFab staging in order and preserve the original argv', async () => {
  await assertAllStages(f => `Z:${f.exe}`);
});
test('Z: backslash and lowercase host paths use the same bootstrap contract', async () => {
  await assertAllStages(f => `Z:${f.exe.replaceAll('/', '\\')}`);
  await assertAllStages(f => `z:${f.exe.replaceAll('/', '\\')}`);
});
test('absolute host paths keep the existing bootstrap order and arguments', async () => {
  await assertAllStages(f => f.exe);
});
test('Z: host paths with spaces and non-ASCII keep argv and staging intact', async () => {
  await assertAllStages(f => `Z:${f.exe}`, '.xodus-chain-space ěščř-');
});
test('a failed Z: version bootstrap refuses the game with status 70', async () => {
  const f = await fixture();
  const original = path.join(path.dirname(loader), 'wine.nexus-original');
  const bytes = await fs.readFile(original);
  try {
    await fs.writeFile(original, `#!/bin/sh
case "$1" in
  */gaming-services-version.exe) exit 1 ;;
  *) printf 'TARGET-MUST-NOT-RUN\\n'; exit 23 ;;
esac
`);
    const result = f.run({ NEXUS_GAMING_SERVICES_VERSION_OVERRIDE: undefined, WINEPREFIX: f.view, NEXUS_PLAYFAB_ADAPTER: '0' }, [`Z:${f.exe}`]);
    assert.equal(result.status, 70, result.stderr);
    assert.doesNotMatch(result.stdout, /TARGET-MUST-NOT-RUN/);
    assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), true);
  } finally { await fs.writeFile(original, bytes); await f.close(); }
});
test('other drives, drive-relative names, missing or nonregular targets, and symlinked or writable views keep the old no-staging behavior', async () => {
  const f = await fixture();
  const restore = await stageLoader();
  const alias = path.join(root, '.xodus-chain-alias-z');
  await fs.symlink(f.view, alias);
  await fs.symlink(f.exe, path.join(f.view, 'link.exe'));
  try {
    const cases = [
      `Y:${f.exe}`,
      'Z:Entry.exe',
      'Z:./Entry.exe',
      `Z:${path.join(f.view, 'missing.exe')}`,
      `Z:${f.view}`,
      `Z:${path.join(f.view, 'link.exe')}`,
      `Z:${path.join(alias, 'Entry.exe')}`,
      '--version',
    ];
    for (const argument of cases) {
      const result = f.run({ NEXUS_GAMING_SERVICES_VERSION_OVERRIDE: '0' }, [argument]);
      assert.equal(result.status, 23, `${argument}: ${result.stderr}`);
      const lines = result.stdout.trimEnd().split('\n');
      assert.equal(lines[0], 'stage:game', argument);
      assert.deepEqual(lines.slice(1, 2), [`argv:${argument}`], argument);
      assert.match(lines[2], /^map:42:unrelated\.dll\|3:/, argument);
      assert.match(lines[3], /^exemap:42:unrelated\.exe\|3:/, argument);
      assert.equal(lines[4], 'overrides:winhttp=b', argument);
      assert.equal(lines[5], 'fd3:present', argument);
      assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), true, argument);
      await assert.rejects(fs.access(path.join(f.view, 'nexus_pgs_native.dll')));
    }
    await fs.chmod(f.view, 0o775);
    const writable = f.run({ NEXUS_GAMING_SERVICES_VERSION_OVERRIDE: '0' }, [`Z:${f.exe}`]);
    assert.equal(writable.status, 23, writable.stderr);
    assert.equal(writable.stdout.trimEnd().split('\n')[0], 'stage:game');
    assert.equal((await fs.lstat(path.join(f.view, 'PlayFabGameSave.dll'))).isSymbolicLink(), true);
    await assert.rejects(fs.access(path.join(f.view, 'nexus_pgs_native.dll')));
  } finally {
    await fs.chmod(f.view, 0o700).catch(() => undefined);
    await restore();
    await f.close();
  }
});
