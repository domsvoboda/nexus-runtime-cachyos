// SPDX-License-Identifier: MIT
// Capabilities come from the exact pinned C++ source, never from a title or
// a launcher preference. Older modules need not have this optional manifest.
import fs from 'node:fs/promises';
import path from 'node:path';
export const cloudSaveDisable = 'cloud-save-disable-v1';
const known = new Set(['xuser-offline-identity-v2', 'xgame-invitations-v1', cloudSaveDisable]);
export async function moduleCapabilities(directory) {
  let bytes;
  try { bytes = await fs.readFile(path.join(directory, 'nexus-capabilities.json')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  if (bytes.length > 4096) throw Error('C++ capability manifest exceeds limit');
  const value = JSON.parse(bytes);
  if (!value || value.schema !== 1 || Object.keys(value).sort().join(',') !== 'features,schema' ||
      !Array.isArray(value.features) || value.features.length > known.size ||
      value.features.some(feature => !known.has(feature)) || new Set(value.features).size !== value.features.length)
    throw Error('Unsupported C++ capability manifest');
  return [...value.features];
}

// Old Wine pins remain usable. Only advertise support if the packaged
// XInput ordinal 108 provider has the opt-in on every target architecture.
export async function xinputCapabilities(files, architectures) {
  const marker = Buffer.from('NEXUS_XINPUT_STEAM_XBOX\0', 'utf16le');
  for (const arch of architectures) {
    const dll = await fs.readFile(path.join(files, `lib/wine/${arch}-windows/xinput1_4.dll`));
    if (!dll.includes(marker)) return [];
  }
  return ['xinput-steam-xbox-v1'];
}

export async function assertCloudSaveLoaders(files) {
  // Prevent a new SDK pin alone from advertising a policy that older Wine
  // can bypass. Native validation separately exercises the real load order.
  const marker = 'Nexus cloud-save opt-out: packaged XGameRuntime required';
  for (const arch of ['x86_64', 'i386']) {
    const loader = await fs.readFile(path.join(files, `lib/wine/${arch}-unix/ntdll.so`));
    if (!loader.includes(marker)) throw Error(`Missing Cloud Save loader guard: ${arch}`);
  }
}
