// SPDX-License-Identifier: MIT
import fs from 'node:fs/promises';
import path from 'node:path';
import {project,run,sha256,vkd3dAllocatorPaths} from './inputs.mjs';

async function verifySources(directory,pin,prepared){
  if(run('git',['rev-parse','HEAD'],directory,{capture:true}).trim()!==pin.commit)throw Error('vkd3d-proton checkout changed');
  const changed=run('git',['diff','--name-only','HEAD'],directory,{capture:true}).trim().split('\n').filter(Boolean).sort();
  if(changed.join(',')!==(prepared?vkd3dAllocatorPaths.join(','):'')||run('git',['ls-files','--others','--exclude-standard'],directory,{capture:true}).trim())throw Error('Unexpected vkd3d-proton source changes');
  const checksums=prepared?pin.expectedSources:pin.originalSources;
  for(const name of vkd3dAllocatorPaths){
    const file=path.join(directory,name);
    if(!(await fs.lstat(file)).isFile()||sha256(await fs.readFile(file))!==checksums[name])throw Error('vkd3d-proton allocator source mismatch: '+name);
  }
}

export async function prepareVkd3dAllocator(directory,pin){
  await verifySources(directory,pin,false);
  const bytes=await fs.readFile(path.join(project,pin.file));
  if(sha256(bytes)!==pin.sha256)throw Error('vkd3d-proton allocator patch mismatch');
  run('git',['apply','--check','--whitespace=error','-'],directory,{input:bytes});
  run('git',['apply','--whitespace=error','-'],directory,{input:bytes});
  await verifyPreparedVkd3dAllocator(directory,pin);
}

export async function verifyPreparedVkd3dAllocator(directory,pin){
  await verifySources(directory,pin,true);
}
