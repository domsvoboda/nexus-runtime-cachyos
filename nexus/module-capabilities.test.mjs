import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {assertCloudSaveLoaders,cloudSaveDisable,moduleCapabilities,xinputCapabilities} from './module-capabilities.mjs';
test('XInput support requires matching Wine providers, not the broad Winebus switch', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-xinput-'));
  try {
    const arches = ['x86_64', 'i386'];
    const marker = Buffer.from('NEXUS_XINPUT_STEAM_XBOX\0', 'utf16le');
    for (const arch of arches) {
      const directory = path.join(root, `lib/wine/${arch}-windows`);
      await fs.mkdir(directory, {recursive:true});
      await fs.writeFile(path.join(directory, 'xinput1_4.dll'), arch === 'i386' ? 'PROTON_SPOOF_STEAMINPUT_VIDPID' : marker);
    }
    assert.deepEqual(await xinputCapabilities(root, arches), []);
    await fs.writeFile(path.join(root, 'lib/wine/i386-windows/xinput1_4.dll'), marker);
    assert.deepEqual(await xinputCapabilities(root, arches), ['xinput-steam-xbox-v1']);
  } finally { await fs.rm(root, {recursive:true,force:true}); }
});
test('offline identity is advertised only by the exact module manifest', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-module-cap-'));
  try {
    assert.deepEqual(await moduleCapabilities(root), []);
    const file = path.join(root, 'nexus-capabilities.json');
    await fs.writeFile(file, JSON.stringify({schema:1, features:['xuser-offline-identity-v2']}));
    const first = await moduleCapabilities(root); first.length = 0;
    assert.deepEqual(await moduleCapabilities(root), ['xuser-offline-identity-v2']);
    await fs.writeFile(file, JSON.stringify({schema:1, features:['xuser-offline-identity-v2','xgame-invitations-v1']}));
    assert.deepEqual(await moduleCapabilities(root), ['xuser-offline-identity-v2','xgame-invitations-v1']);
    for (const invalid of [{schema:2,features:[]}, {schema:1,features:['invented']}, {schema:1,features:['xuser-offline-identity-v2','xuser-offline-identity-v2']}, {schema:1,features:[],extra:true}, null]) {
      await fs.writeFile(file, JSON.stringify(invalid));
      await assert.rejects(moduleCapabilities(root));
    }
  } finally { await fs.rm(root, {recursive:true,force:true}); }
});

test('a cloud save SDK flag needs both packaged loader guards', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-cloud-save-loader-'));
  try {
    await fs.writeFile(path.join(root, 'nexus-capabilities.json'), JSON.stringify({schema:1,features:[cloudSaveDisable]}));
    assert.deepEqual(await moduleCapabilities(root), [cloudSaveDisable]);
    const marker = 'Nexus cloud-save opt-out: packaged XGameRuntime required';
    for (const [arch,contents] of [['x86_64',marker],['i386','old loader']]) {
      const directory = path.join(root, `lib/wine/${arch}-unix`);
      await fs.mkdir(directory,{recursive:true});
      await fs.writeFile(path.join(directory,'ntdll.so'),contents);
    }
    await assert.rejects(assertCloudSaveLoaders(root), /Missing Cloud Save loader guard: i386/);
    await fs.writeFile(path.join(root,'lib/wine/i386-unix/ntdll.so'),marker);
    await assertCloudSaveLoaders(root);
  } finally { await fs.rm(root, {recursive:true,force:true}); }
});
