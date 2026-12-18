// SPDX-License-Identifier: MIT
import fs from 'node:fs/promises';
import path from 'node:path';
import {prepareXml2Source,verifyXml2Source,xml2Directory} from './xml2-source.mjs';
import {availableParallelism} from 'node:os';
import {sourceModulePlan} from './source-module-plan.mjs';
import {sourceInventory} from './ci/initialize-source.mjs';
import {project,repository,run,readJson,sha256,verifyInputs,verifySourceGraph,sourceEnvironment} from './inputs.mjs';
import {verifyAuxiliary} from './auxiliary.mjs';
import {sdkConfigureArgs,sdkContainerOption,sdkBuildJobs,sdkBuildPlan,sdkHostEnvironment,captureSdkConfiguration,verifyPreparedSdkConfiguration} from './sdk-build-plan.mjs';
import {assembleRuntime} from './assemble-runtime.mjs';
import {requireShaderVersion} from './shader-version.mjs';
import {targetArgument} from './target.mjs';
import {llvmMingwPin} from './llvm-mingw.mjs';
import {prepareFexSource,verifyPreparedFex} from './fex-source.mjs';
import {prepareVkd3dSource,verifyPreparedVkd3dSource,verifyVkd3dOcclusion} from './vkd3d-source.mjs';
import {nvmlPreflightRequired} from './nvml-preflight.mjs';
import {collectRuntimeDependencySources} from './runtime-dependency-sources.mjs';
import {CACHYOS_FAMILY,verifyLocalFeatureMatrix} from './build-config-parity.mjs';
const localBuild=process.argv.includes('--local');
if(localBuild&&Object.keys(process.env).some(key=>key.startsWith('GITHUB_')))throw Error('Local builds cannot run in GitHub workflows');
if(!localBuild&&process.env.GITHUB_REF&&process.env.GITHUB_REF!=='refs/heads/main')throw Error('Distribution builds are main-only');
const {target,args}=targetArgument(process.argv.slice(2).filter(arg=>arg!=='--local'));
const [auxArg,workArg,outputArg,resumeArg]=args;
if(!auxArg||!workArg||!outputArg||args.length>4||resumeArg&&resumeArg!=='--resume')throw Error('Usage: build-runtime.mjs [--arch x86_64|arm64] AUXILIARY NEW_WORK NEW_OUTPUT [--resume]');
const aux=await fs.realpath(auxArg),work=path.resolve(workArg),output=path.resolve(outputArg),resume=resumeArg==='--resume';
const {inputs}=await verifyInputs(),lockHash=sha256(await fs.readFile(path.join(project,'inputs.lock.json'))),sdk=inputs[target.sdk];
if(inputs.variant&&!inputs.variant.architectures.includes(target.name))throw Error('Runtime variant architecture is not reviewed');
// The local build configuration must match the pinned official feature
// contract before any work directory, configure step or source preparation.
// This runs before the fresh/resume split, so neither path can prepare or
// resume a tree whose feature defaults or build fragments were silently
// changed.
if(inputs.variant?.family===CACHYOS_FAMILY)verifyLocalFeatureMatrix(repository);
const verifiedAux=await verifyAuxiliary(aux,inputs,target),auxiliary=verifiedAux.manifest;
if(target.name==='arm64'&&llvmMingwPin().sha256!==auxiliary.toolchain.sha256)throw Error('Auxiliary toolchain differs from the workflow pin');
const engine=sdkContainerOption(process.env.NEXUS_CONTAINER_ENGINE).split('=')[1],jobs=sdkBuildJobs(process.env.NEXUS_BUILD_JOBS??availableParallelism());
const source=repository,wine=path.join(source,'wine'),shader=path.join(source,'vkd3d'),fex=path.join(source,'FEX');
const vkd3dProton=path.join(source,'vkd3d-proton');
const vkd3dPatches=[inputs.vkd3dAllocator];
const stateFile=path.join(work,'prepared.json'),build=path.join(work,'sdk-build');
let graph,name,epoch,xml2SourceState;
const xml2Lock=path.join(wine,'dlls/xgameruntime/cmake/xml2.lock.json');
if(!resume){
  ({graph}=await verifySourceGraph({full:true,main:!localBuild}));
  await fs.mkdir(work,{recursive:false});
  await fs.writeFile(path.join(work,'source-module-plan.json'),JSON.stringify({schema:1,...sourceModulePlan(sourceInventory(),inputs.variant?.family)},null,2)+'\n',{flag:'wx'});
  if(inputs.xml2Source)xml2SourceState=await prepareXml2Source(wine,work,inputs.xml2Source,xml2Lock);
  name=(inputs.variant?'nexus-runtime-cachyos-11.0-experimental':'nexus-runtime-11.0-experimental')+target.suffix+'-g'+graph.proton.slice(0,8);
  epoch=run('git',['log','-1','--format=%ct'],source,{capture:true}).trim();
  const configure=await fs.readFile(path.join(shader,'configure.ac'),'utf8');
  requireShaderVersion(configure,inputs.shader.version);
  run('git',['apply','--check',path.join(project,inputs.shader.file)],shader);
  run('git',['apply',path.join(project,inputs.shader.file)],shader);
  await prepareFexSource(fex,inputs.fex);
  await prepareVkd3dSource(vkd3dProton,vkd3dPatches);
  await fs.mkdir(path.join(wine,'include/nghttp2'));
  for(const header of Object.keys(auxiliary.headers))await fs.copyFile(path.join(aux,'components/nghttp2',header),path.join(wine,'include/nghttp2',header),fs.constants.COPYFILE_EXCL);
  await fs.mkdir(build);
  run(path.join(source,'configure.sh'),sdkConfigureArgs({name,engine,sdk,arch:target.name,variant:inputs.variant?.family}),build,inputs.variant?{env:{...sourceEnvironment(),...sdkHostEnvironment(inputs.variant.family)}}:{});
  const sdkConfiguration=captureSdkConfiguration(await fs.readFile(path.join(build,'Makefile'),'utf8'),{source,name,sdk,engine,arch:target.name,variant:inputs.variant?.family});
  await fs.writeFile(stateFile,JSON.stringify({schema:1,localBuild,graph,name,epoch,engine,arch:target.name,source,inputsSha256:lockHash,sdkConfiguration,xml2Source:xml2SourceState,...verifiedAux},null,2)+'\n',{flag:'wx'});
}else{
  const state=await readJson(stateFile);
  ({graph,name,epoch}=state);
  if(Boolean(state.localBuild)!==localBuild)throw Error('Resume build mode mismatch');
  if(state.schema!==1||state.source!==source||state.engine!==engine||(state.arch??'x86_64')!==target.name||state.inputsSha256!==lockHash||state.manifestSha256!==verifiedAux.manifestSha256||state.mediaSha256!==verifiedAux.mediaSha256)throw Error('Resume input mismatch');
  if(run('git',['rev-parse','HEAD'],source,{capture:true}).trim()!==graph.proton||(!localBuild&&run('git',['rev-parse','refs/remotes/origin/main'],source,{capture:true}).trim()!==graph.proton))throw Error('Resume requires the exact selected main source');
  if(JSON.stringify(state.graph.xml2Source)!==JSON.stringify(inputs.xml2Source))throw Error('Prepared XML graph changed');
  if(inputs.xml2Source){xml2SourceState=await verifyXml2Source(work,inputs.xml2Source,xml2Lock);if(JSON.stringify(state.xml2Source)!==JSON.stringify(xml2SourceState))throw Error('Prepared XML source changed');}
  verifyPreparedSdkConfiguration(await fs.readFile(path.join(build,'Makefile'),'utf8'),{source,name,sdk,engine,arch:target.name,variant:inputs.variant?.family},state.sdkConfiguration);
}
// Reject edits even on resume. Only the exact checksum-verified patches
// and nghttp2 headers may differ from the pinned source graph.
for(const [directory,expected]of [[source,graph.proton],[wine,graph.wine],[path.join(wine,'dlls/xgameruntime'),graph.xgameruntime]]){
  if(run('git',['rev-parse','HEAD'],directory,{capture:true}).trim()!==expected||run('git',['diff','--ignore-submodules=all','HEAD'],directory,{capture:true}).trim())throw Error('Prepared fork source changed');
}
for(const [module,expected]of Object.entries(graph.modules))if(run('git',['rev-parse','HEAD'],path.join(source,module),{capture:true}).trim()!==expected)throw Error('Prepared graphics source changed');
for(const entry of graph.submodules){
  const match=/^ ([a-f0-9]{40}) (\S+)/.exec(entry);
  if(!match)throw Error('Malformed prepared source graph');
  const directory=path.join(source,match[2]);
  if(run('git',['rev-parse','HEAD'],directory,{capture:true}).trim()!==match[1])throw Error('Prepared dependency checkout changed: '+match[2]);
  if(!['vkd3d','vkd3d-proton','FEX'].includes(match[2])&&run('git',['diff','--ignore-submodules=all','HEAD'],directory,{capture:true}).trim())throw Error('Prepared dependency source changed: '+match[2]);
}
await verifyPreparedFex(fex,inputs.fex);
await verifyPreparedVkd3dSource(vkd3dProton,vkd3dPatches);
await verifyVkd3dOcclusion(vkd3dProton,inputs.vkd3dOcclusion);
const changed=run('git',['diff','--name-only','HEAD'],shader,{capture:true}).trim().split('\n').filter(Boolean).sort();
if(changed.join(',')!==Object.keys(inputs.shader.expectedSources).sort().join(','))throw Error('Unexpected shader changes');
for(const [file,expected]of Object.entries(inputs.shader.expectedSources))if(sha256(await fs.readFile(path.join(shader,file)))!==expected)throw Error('Shader source checksum mismatch');
for(const [file,expected]of Object.entries(auxiliary.headers))if(sha256(await fs.readFile(path.join(wine,'include/nghttp2',file)))!==expected)throw Error('Prepared HTTP header mismatch');
try{await fs.lstat(output);throw Error('Output already exists');}catch(error){if(error.code!=='ENOENT')throw error;}
const redist=path.join(build,'redist-'+graph.proton.slice(0,8));
// NVML host preflight: bind the pinned header to the real module Git identity
// after the source checks and before the first SDK recipe. The container step
// requires this proof; it does not read Git metadata. The preflight is demanded
// only when the prepared source graph contains the pinned module, parsed from
// the exact module path so a trailing submodule description cannot hide it, and
// a missing audited lock or helper is then a hard error instead of a silent
// skip.
if(nvmlPreflightRequired(graph.submodules)){
  const nvmlLock=path.join(source,'nexus/nvml-header.lock.json'),nvmlHelper=path.join(source,'nexus/prepare-nvml-header.sh');
  for(const input of [nvmlLock,nvmlHelper])await fs.access(input).catch(()=>{throw Error('Pinned NVML module requires its audited host preflight input: '+input);});
  run(nvmlHelper,['host-prepare','--source',source,'--proof',path.join(build,'nvml-header-proof.json')],build);
}
for(const stage of sdkBuildPlan(build,epoch,jobs,redist,target.hostTools,inputs.xml2Source?path.join(work,xml2Directory):undefined)){console.log(stage.name);run('make',stage.args,build,{timeout:stage.timeout});}
await collectRuntimeDependencySources(path.join(redist,'files'),work);
await verifyAuxiliary(aux,inputs,target);
await assembleRuntime({work,build,redist,source,wine,aux,output,name,inputs,graph,auxiliary,lockHash,target,localBuild});

if(localBuild)await fs.writeFile(path.join(output,'LOCAL_ONLY.json'),JSON.stringify({schema:1,localBuild:true,publishable:false,sourceGraph:graph},null,2)+'\n',{flag:'wx'});
