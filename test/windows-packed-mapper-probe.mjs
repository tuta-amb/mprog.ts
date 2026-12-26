// Temporary diagnostic only; not part of the product test corpus.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const self = fileURLToPath(import.meta.url);
const root = resolve(dirname(self), "..");
const node = process.execPath;
const json = (v) => console.log(JSON.stringify(v));
const diagnostic = (d) => ({ code: d.code, name: d.fileName, text: d.text });
const write = (p, v) => writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v));

function run(args, cwd, label, expect=false, env=process.env) {
  const r = spawnSync(node, args, {cwd, env, encoding:"utf8", timeout:90_000, windowsHide:true});
  json({label,cwd,args:args.map(String),status:r.status,signal:r.signal,out:label.startsWith("pack ")?undefined:r.stdout,err:r.stderr,error:r.error?.message});
  if(expect) {assert.ifError(r.error);assert.equal(r.status,0,r.stderr+r.stdout);}
  return r;
}
function nativeModule(consumer, path) {
  return import(pathToFileURL(join(consumer,"node_modules",path)).href);
}

async function inspect(consumer,config,entry,discovery,masked,local) {
  const {API}=await nativeModule(consumer,"typescript/dist/api/sync/api.js");
  const {createFileSystemLayer}=await nativeModule(consumer,"typescript/dist/api/fs.js");
  const ast=await nativeModule(consumer,"typescript/dist/ast/index.js");
  const {readProjectOwnership}=await nativeModule(consumer,"mprog.ts/dist/project-ownership.js");
  const {projectInputMask}=await nativeModule(consumer,"mprog.ts/dist/project-input-mask.js");
  const owners=readProjectOwnership(config);
  const mask=projectInputMask(masked?owners.removedPaths:[]);
  const opts={runExternalCode:true,...(masked?{fs:mask.fs}:{}),...(local?{cwd:dirname(config)}:{})};
  using api=new API(opts);
  const preliminary=api.parseConfigFile(config);
  const args=discovery?{openFiles:[entry]}:{openProjects:[config]};
  const fs=masked?{fileSystem:createFileSystemLayer([], {removedPaths:mask.forRoots(preliminary.fileNames)})}:{};
  using snap=api.createSnapshot({...args,...fs,ensurePrograms:true});
  const p=discovery?snap.getDefaultProjectForFile(entry):snap.getConfiguredProject(config);
  json({discovery,masked,local,actualCwd:process.cwd(),requestedConfig:config,entry,selected:p?.configFileName,preliminary:preliminary.fileNames,removed: masked?owners.removedPaths:[],parsed:p?.parsedCommandLine.fileNames,preliminaryDiagnostics:preliminary.errors.map(diagnostic)});
  if(!p) return;
  const program=p.program;
  for(const filename of program.getSourceFileNames().filter(s=>s.includes("fixture-dual-ordinary")||s.endsWith("main.mts")||s.includes("neighbor.ts"))) {
    const sf=program.getSourceFile(filename);
    json({filename,actual:sf?.fileName,path:sf?.path,virtual:sf?.virtualFileName,canonical:sf?.canonicalSourceFileName,supplemental:sf?.supplementalSourceFileNames,contentMapper:sf?.contentMapper,declaration:sf?.isDeclarationFile,metadata:program.getSourceFileMetadata(filename)});
    for(const stmt of sf?.statements??[]) {
      if(ast.isImportDeclaration(stmt)&&ast.isStringLiteral(stmt.moduleSpecifier)) {
        json({import:stmt.moduleSpecifier.text,from:filename,mode:program.getModeForUsageLocation(filename,stmt.moduleSpecifier),resolution:program.getResolvedModuleFromModuleSpecifier(stmt.moduleSpecifier)});
      }
    }
  }
  for(const [label,check] of [
    ["program",()=>program.getProgramDiagnostics()],
    ["global",()=>program.getGlobalDiagnostics()],
    ["syntactic",()=>program.getSyntacticDiagnostics()],
    ["semantic",()=>program.getSemanticDiagnostics()],
    ["declaration",()=>program.getDeclarationDiagnostics()],
  ]) {
    try{json({diagnosticKind:label,values:check().map(diagnostic)})}catch(e){json({diagnosticKind:label,error:e.message})}
  }
  for(const [kind,get] of [["emit",()=>program.emitToString()],["dts",()=>program.getDeclarationEmit(program.getRootFileNames())]]) {
    try{const e=get();json({emit:kind,skipped:e.emitSkipped,diagnostics:e.diagnostics.map(diagnostic),files:[...e.outputFiles].map(([n,f])=>({n,source:f.sourceFileName}))})}catch(e){json({emit:kind,error:e.message})}
  }
}

if(process.argv[2]==="inspect") {
  try{
    const [consumer,config,entry,discovery,masked,local]=process.argv.slice(3);
    await inspect(consumer,config,entry,discovery==="yes",masked==="yes",local==="yes");
  }catch(e){console.error("Probe exception",e.stack);process.exitCode=1;}
} else {
  const work=mkdtempSync(join(tmpdir(),"mprog pack "));
  const consumer=join(work,"independent consumer");
  const lib=join(work,"dual package");
  const project=join(consumer,"configured project 🦊");
  const trace=join(work,"mapper.ndjson");
  const env={...process.env,MPROG_PROBE_MAPPER_TRACE:trace};
  const npm=[process.env.npm_execpath,join(dirname(node),"node_modules/npm/bin/npm-cli.js"),join(dirname(node),"../lib/node_modules/npm/bin/npm-cli.js")].find(p=>p&&existsSync(p));
  assert.ok(npm);
  function runN(args,cwd,label,expect=false) {
    if(existsSync(trace)) rmSync(trace);
    const r=run(args,cwd,label,expect,env);
    if(existsSync(trace))json({label,mapperTrace:readFileSync(trace,"utf8").trim().split("\n").map(JSON.parse)});
    return r;
  }
  const packed=(dir,label,dest)=>JSON.parse(runN([npm,"pack","--json","--offline","--ignore-scripts","--pack-destination",dest],dir,label,true).stdout)[0].filename;
  const install=(artifact,label,save=false)=>runN([npm,"install","--offline","--omit=dev","--ignore-scripts","--no-audit","--no-fund",...(save?[]:["--no-save"]),join(work,artifact)],consumer,label,true);
  try {
    mkdirSync(consumer);mkdirSync(project);mkdirSync(lib);
    write(join(consumer,"package.json"),{name:"mprog-consumer",type:"module",private:true});
    install(packed(root,"pack mprog",work),"install mprog",true);
    const installed=join(consumer,"node_modules","mprog.ts");
    assert.equal(lstatSync(installed).isSymbolicLink(),false);
    const cli=join(installed,"dist/cli.js"), native=join(consumer,"node_modules/typescript/bin/tsc");
    const main=join(project,"main.mts"),cfg=join(project,"tsconfig.json");
    const config={compilerOptions:{module:"nodenext",outDir:"out",rootDir:".",declaration:true,types:[]},files:["main.mts"]};
    write(main,"export const answer = 6 * 7;\r\n");write(cfg,config);
    runN([cli,"build","-p",project],work,"prior ordinary build exactly as pack test",true);
    write(join(lib,"package.json"),{name:"fixture-dual-ordinary",version:"1.0.0",type:"module",exports:{".":{types:"./signature.tmacro",import:"./actual.mjs"}}});
    write(join(lib,"signature.tmacro"),'import type {Quote} from "mprog.ts/meta"; throw Error("the ordinary import ran its type owner"); export function answer():Quote<number>{return quote {0};}');
    write(join(lib,"actual.mjs"),"export function answer(){return 73}");
    // Preserve exact pack fixture install semantics: do not omit deps or
    // recreate package owners by a symlink.
    install(packed(lib,"pack dual library",work),"install dual ordinary");
    assert.ok(existsSync(cli));
    write(main,'import {answer as call} from "fixture-dual-ordinary"; export const answer=call();');
    write(cfg,{...config,contentMappers:[{package:"mprog.ts",extensions:[".tmacro"]}]});
    const longWork=realpathSync.native(work);
    const shortWork=process.platform==="win32" ? execFileSync("cmd.exe",["/d","/c","chcp 65001 >nul && for %I in (.) do @echo %~sI"],{cwd:work,encoding:"utf8"}).trim():work;
    const spellings=[...new Set([work,longWork,shortWork])];
    json({platform:process.platform,tmp:tmpdir(),work,longWork,shortWork,actual:realpathSync.native(shortWork),samePhysical:spellings.map(p=>[p,lstatSync(p,{bigint:true}).dev.toString(),lstatSync(p,{bigint:true}).ino.toString()])});
    if(process.platform==="win32"&&process.env.GITHUB_ACTIONS) assert.ok(spellings.length>1,"need actual Windows aliases");
    runN([cli,"build",main],work,"original repeated positional packed ESM fixture");
    for(const w of spellings) {
      assert.equal(realpathSync.native(w),longWork);
      const c=join(w,basename(consumer)),p=join(c,basename(project)),g=join(p,"tsconfig.json"),e=join(p,"main.mts");
      runN([native,"-p",g,"--runExternalCode","--noEmit","--pretty","false"],work,"stock CLI "+w);
      runN([self,"inspect",c,g,e,"yes","no","no"],work,"native positional "+w);
      for(const masked of ["no","yes"]) for(const local of ["no","yes"]) {
        runN([self,"inspect",c,g,e,"no",masked,local],work,"native configured "+w+" masked="+masked+" projectCwd="+local);
      }
      runN([cli,"check",e],work,"mprog check positional "+w);
      runN([cli,"check","-p",g],work,"mprog check explicit "+w);
      runN([cli,"build",e],work,"mprog build positional "+w);
      runN([cli,"build","-p",g],work,"mprog build explicit "+w);
    }
    // TypeScript controls module format from the actual retained package
    // boundary. Changing only the temporary package's manifest distinguishes
    // an ESM-only mismatch from a global extension assumption.
    const manifest=join(consumer,"node_modules","fixture-dual-ordinary","package.json");
    write(manifest,{...JSON.parse(readFileSync(manifest,"utf8")),type:"commonjs"});
    for(const w of [...new Set([work,longWork])]) {
      const c=join(w,basename(consumer)),p=join(c,basename(project));
      runN([self,"inspect",c,join(p,"tsconfig.json"),join(p,"main.mts"),"no","yes","no"],work,"native CJS package "+w);
    }
  } finally {rmSync(work,{recursive:true,force:true,maxRetries:8,retryDelay:100});}
}
