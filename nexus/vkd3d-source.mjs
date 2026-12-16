// SPDX-License-Identifier: MIT
import fs from 'node:fs/promises';
import path from 'node:path';
import {project,run,sha256} from './inputs.mjs';

async function verifySources(directory,pins,prepared){
  const head=run('git',['rev-parse','HEAD'],directory,{capture:true}).trim();
  if(pins.some(pin=>pin.commit!==head))throw Error('vkd3d checkout changed: '+directory);
  const checksums=pins.flatMap(pin=>Object.entries(prepared?pin.expectedSources:pin.originalSources));
  const expected=prepared?checksums.map(([name])=>name).sort():[];
  const changed=run('git',['diff','--name-only','-z','HEAD'],directory,{capture:true}).split('\0').filter(Boolean).sort();
  if(changed.join('\0')!==expected.join('\0')||run('git',['ls-files','--others','--exclude-standard','-z'],directory,{capture:true}))throw Error('Unexpected vkd3d source changes: '+directory);
  for(const [name,checksum]of checksums){
    const file=path.join(directory,name);
    if(!(await fs.lstat(file)).isFile()||sha256(await fs.readFile(file))!==checksum)throw Error('vkd3d source mismatch: '+file);
  }
}

export async function prepareVkd3dSource(directory,pins){
  await verifySources(directory,pins,false);
  for(const pin of pins){
    const bytes=await fs.readFile(path.join(project,pin.file));
    if(sha256(bytes)!==pin.sha256)throw Error('Graphics patch mismatch: '+pin.file);
    run('git',['apply','--check','--whitespace=error','-'],directory,{input:bytes});
    run('git',['apply','--whitespace=error','-'],directory,{input:bytes});
  }
  await verifyPreparedVkd3dSource(directory,pins);
}

export async function verifyPreparedVkd3dSource(directory,pins){
  await verifySources(directory,pins,true);
}

export async function verifyVkd3dOcclusion(directory,pin){
  const head=run('git',['rev-parse','HEAD'],directory,{capture:true}).trim();
  const file=path.join(directory,'libs/vkd3d/swapchain.c');
  if(head!==pin.commit||!(await fs.lstat(file)).isFile()||sha256(await fs.readFile(file))!==pin.swapchainSha256)
    throw Error('Upstream vkd3d-proton occlusion source mismatch');
}
