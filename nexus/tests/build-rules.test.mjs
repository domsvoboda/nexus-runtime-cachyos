// SPDX-License-Identifier: MIT
// Small MinGW fixtures exercise the actual Proton make dependency graph.
// They do not validate Wine, XGameRuntime or a distribution candidate.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const source=fs.readFileSync(path.join(root,'Makefile.in'),'utf8');
const begin=source.indexOf('## xgameruntime\n');
const end=source.indexOf('## Windows Symbol Store creation',begin);
assert.ok(begin>=0&&end>begin);
const rules=source.slice(begin,end).split('\n').filter(line=>!line.startsWith('##')).join('\n');
const moduleBegin=source.indexOf('ifeq ($(module),xgameruntime)');
const moduleEnd=source.indexOf('\nendif',moduleBegin);
assert.ok(moduleBegin>=0&&moduleEnd>moduleBegin);
const modules=source.slice(moduleBegin,moduleEnd+'\nendif'.length);
const scriptName='nexus-text-entry.py';
const scriptBytes=Buffer.from('# inert fixture\r\npass');
const abis=[['i386-windows',0x14c],['x86_64-windows',0x8664]];
function fixture(barrier){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-proton-rules-'));
    const src=path.join(dir,'source/wine/dlls/xgameruntime');
    const obj=path.join(dir,'obj');fs.mkdirSync(src,{recursive:true});fs.mkdirSync(obj);
    fs.writeFileSync(path.join(src,'fixture.cpp'),'extern "C" __declspec(dllexport) int fixture_value() { return 42; }\n');
    fs.writeFileSync(path.join(src,'host.cpp'),'int main() { return 0; }\n');
    fs.writeFileSync(path.join(src,scriptName),scriptBytes);
    fs.writeFileSync(path.join(src,'CMakeLists.txt'),`cmake_minimum_required(VERSION 3.20)
if(NOT EXISTS "\${WIDL}" OR NOT EXISTS "\${NEXUS_WINEBUILD}")
  message(FATAL_ERROR "Wine host tools were not completed before configure")
endif()
project(make_graph_fixture LANGUAGES CXX)
if(NOT NEXUS_WINE_BUILTIN OR ENABLE_TESTS)
  message(FATAL_ERROR "Wrong distribution mode")
endif()
file(APPEND "${dir}/configure.log" "\${CMAKE_INSTALL_LIBDIR}\\n")
add_library(xgameruntime SHARED fixture.cpp)
set_target_properties(xgameruntime PROPERTIES PREFIX "")
add_executable(nexus-text-entry-host host.cpp)
install(TARGETS xgameruntime nexus-text-entry-host RUNTIME DESTINATION \${CMAKE_INSTALL_LIBDIR})
install(FILES ${scriptName} DESTINATION \${CMAKE_INSTALL_LIBDIR}
        PERMISSIONS OWNER_READ OWNER_WRITE GROUP_READ)
`);
    for(const [abi,cpu]of [['win32','i686'],['win64','x86_64']])fs.writeFileSync(path.join(src,abi+'-target.cmake'),`set(CMAKE_SYSTEM_NAME Windows)\nset(CMAKE_CXX_COMPILER ${cpu}-w64-mingw32-g++)\n`);
    let block=rules;
    if(!barrier)block=block.replace(/^\$\(OBJ\)\/\.xgameruntime-i386-configure[^\n]*\n/m,'');
    const content=`.DEFAULT_GOAL := default_pfx
SHELL := /bin/bash
SRC := ${root}
SRCDIR := ${dir}/source
OBJ := ${obj}
DST_LIBDIR := ${dir}/dist/lib
HOST_ARCH := x86_64
ARCHS := i386-windows x86_64-windows
J := 4
CFLAGS := -g
OBJCOPY := x86_64-w64-mingw32-objcopy
WINE_SRC := ${dir}/source/wine
WINE_x86_64_OBJ := ${obj}/host
include ${root}/make/utility.mk
include ${root}/make/rules-source.mk
include ${root}/make/rules-common.mk
include ${root}/make/rules-cmake.mk
${block}
${modules}
$(OBJ)/.wine-x86_64-tools:
\tsleep 0.1
\tmkdir -p $(WINE_x86_64_OBJ)/tools/widl $(WINE_x86_64_OBJ)/tools/winebuild
\ttouch $(WINE_x86_64_OBJ)/tools/widl/widl $(WINE_x86_64_OBJ)/tools/winebuild/winebuild
\ttouch $@
`;
    fs.writeFileSync(path.join(dir,'Makefile'),content);
    return dir;
}
test('Xalia distribution strips imported write bits without following symlinks',()=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'nexus-xalia-rules-'));
    try{
        const src=path.join(dir,'source'),obj=path.join(dir,'obj'),dist=path.join(dir,'dist');
        const sentinel=path.join(dir,'sentinel'),archive=path.join(src,'contrib','fixture.zip');
        fs.mkdirSync(path.dirname(archive),{recursive:true});fs.mkdirSync(obj);
        fs.writeFileSync(sentinel,'keep');fs.chmodSync(sentinel,0o666);
        fs.writeFileSync(path.join(src,'xalia-fixups.gudl'),'fixup\n');
        const zip=spawnSync('python3',['-c',`import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as archive:
    for name, mode, value in [('main.gudl', 0o100666, 'upstream\\n'),
                              ('SDL3.dll', 0o100666, 'SDL'),
                              ('deps/', 0o40777, ''),
                              ('deps/library.dll', 0o100666, 'library'),
                              ('xalia.exe', 0o100777, 'executable'),
                              ('linked', 0o120777, sys.argv[2])]:
        entry = zipfile.ZipInfo(name)
        entry.create_system = 3
        entry.external_attr = mode << 16
        archive.writestr(entry, value)
`,archive,sentinel],{encoding:'utf8'});
        assert.equal(zip.status,0,zip.stderr);
        const start=source.indexOf('XALIA_VER :='),end=source.indexOf('\nall-dist: $(DIST_XALIA)',start);
        assert.ok(start>=0&&end>start);
        fs.writeFileSync(path.join(dir,'Makefile'),`SRC := ${src}\nOBJ := ${obj}\nDST_DIR := ${dist}\nTARGET_ARCH := x86_64\n${source.slice(start,end)}\nxalia: $(DIST_XALIA)\n`);
        const digest=spawnSync('sha256sum',[archive],{encoding:'utf8'});
        assert.equal(digest.status,0,digest.stderr);
        const make=spawnSync('bash',['-c','umask 000; exec make "$@"','xalia-fixture','XALIA_ZIP=fixture.zip',`XALIA_ZIP_SHA256=${digest.stdout.split(' ')[0]}`,'xalia'],{cwd:dir,encoding:'utf8',timeout:30000});
        assert.equal(make.status,0,make.stdout+make.stderr);
        const staged=path.join(dist,'share/xalia');
        for(const [name,mode]of [['.',0o755],['deps',0o755],['deps/library.dll',0o644],['xalia.exe',0o755],['main.gudl',0o644]])
            assert.equal(fs.lstatSync(path.join(staged,name)).mode&0o777,mode,name);
        assert.equal(fs.readFileSync(path.join(staged,'deps/library.dll'),'utf8'),'library');
        assert.equal(fs.readlinkSync(path.join(staged,'linked')),sentinel);
        assert.equal(fs.statSync(sentinel).mode&0o777,0o666);
        assert.equal(fs.readFileSync(sentinel,'utf8'),'keep');
    }finally{fs.rmSync(dir,{recursive:true});}
});
test('the actual parallel CMake rules require the Wine host-tool barrier',()=>{
    const dir=fixture(false);
    try{
        // Missing host tools must fail before even a slow compiler is probed.
        const bin=path.join(dir,'bin'),invoked=path.join(dir,'compiler-invoked');fs.mkdirSync(bin);
        for(const cpu of ['i686','x86_64'])fs.writeFileSync(path.join(bin,cpu+'-w64-mingw32-g++'),'#!'+process.execPath+'\n'+`require('fs').appendFileSync(${JSON.stringify(invoked)},'invoked\\n');setTimeout(()=>process.exit(1),5000);\n`,{mode:0o755});
        const result=spawnSync('make',['-j4','module=xgameruntime','module'],{cwd:dir,encoding:'utf8',timeout:60000,env:{...process.env,PATH:bin+':'+process.env.PATH}});
        assert.notEqual(result.status,0);
        assert.match(result.stdout+result.stderr,/Wine host tools were not completed before configure/);
        assert.equal(fs.existsSync(invoked),false,'Missing host tools must not invoke the compiler');
    }finally{fs.rmSync(dir,{recursive:true});}
});
for(const unstripped of [false,true])test(`module preflight and default prefix package both ABIs (${unstripped?'split debug':'release'})`,()=>{
    const dir=fixture(true);
    try{
        const sentinel=path.join(dir,'sentinel');
        fs.writeFileSync(sentinel,'do not overwrite');
        for(const [abi]of abis){
            const dist=path.join(dir,'dist/lib/wine',abi);
            fs.mkdirSync(dist,{recursive:true});
            fs.symlinkSync(sentinel,path.join(dist,scriptName));
            fs.writeFileSync(path.join(dist,scriptName+'.debug'),'stale');
        }
        for(const target of ['module','default_pfx']){
            const result=spawnSync('make',['-j4','module=xgameruntime',`UNSTRIPPED_BUILD=${unstripped?'1':''}`,target],{cwd:dir,encoding:'utf8',timeout:60000});
            assert.equal(result.status,0,result.stdout+result.stderr);
        }
        const lines=fs.readFileSync(path.join(dir,'configure.log'),'utf8').trim().split('\n').sort();
        assert.deepEqual(lines,['lib/wine/i386-windows','lib/wine/x86_64-windows']);
        assert.equal(fs.readFileSync(sentinel,'utf8'),'do not overwrite');
        for(const [abi,machine]of abis){
            const dist=path.join(dir,'dist/lib/wine',abi);
            const staged=path.join(dir,'obj','dst-xgameruntime-'+abi.split('-')[0],'lib/wine',abi);
            const script=path.join(dist,scriptName), stat=fs.lstatSync(script);
            assert.ok(stat.isFile());
            assert.deepEqual(fs.readFileSync(script),scriptBytes);
            assert.equal(stat.mode & 0o777,fs.statSync(path.join(staged,scriptName)).mode & 0o777);
            assert.equal(fs.existsSync(script+'.debug'),false);
            for(const pe of ['xgameruntime.dll','nexus-text-entry-host.exe']){
                const distPe=path.join(dist,pe),bytes=fs.readFileSync(distPe);
                assert.equal(bytes.readUInt16LE(bytes.readUInt32LE(0x3c)+4),machine);
                assert.notDeepEqual(bytes,fs.readFileSync(path.join(staged,pe)));
                assert.equal(fs.existsSync(distPe+'.debug'),unstripped);
            }
        }
    }finally{fs.rmSync(dir,{recursive:true});}
});
