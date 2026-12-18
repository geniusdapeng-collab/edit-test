import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';
import {packVideoStudio} from './pack-video-studio.mjs';
import {copyRuntimeSources, registerWorkspaceModules} from './pack-workspace-modules.mjs';
const root=path.resolve(import.meta.dirname,'..'),product=JSON.parse(readFileSync(path.join(root,'product.manifest.json')));
const shared=['scripts/live2d-runtime.mjs', 'scripts/tools/lib/cover-delivery-policy.mjs', 'scripts/tools/lib/film-cover-burn.mts', 'scripts/tools/lib/film-cover-proof.mjs', 'scripts/tools/lib/film-cover-subtitles.mjs', 'scripts/tools/lib/film-evidence.mjs', 'scripts/tools/lib/film-review.mts', 'scripts/tools/lib/service-film-receipt.mts','scripts/tools/generation-quality.mjs','scripts/tools/lib/ai-production-defaults.ts','scripts/tools/rhythm-edit.mts','scripts/tools/rhythm-post.mts','scripts/tools/edit-entity.mts','scripts/tools/vision-entity.swift'];
const handoff = [
 'scripts/tools/edit-character-root.mjs', 'scripts/tools/lib/bgm-post-selection.mts',
 'bundles/ai-video/presets/bgm-composer.yml', 'bundles/ai-video/library/bgm-recipes/recipes.json',
 'scripts/tools/lib/clarity-measure.mts', 'scripts/tools/lib/edit-film-review.mts',
 'scripts/tools/lib/service-film-workflow.mjs', 'scripts/tools/lib/edit-service-session.mjs',
 'scripts/tools/lib/codex-video-film.mjs', 'scripts/tools/lib/codex-video-film-admission.mjs',
 'scripts/tools/lib/control-review.mjs', 'scripts/tools/control-review.mjs',
 'scripts/tools/lib/film-caption-text.mjs', 'scripts/tools/edit-control-preview.mjs',
 'scripts/tools/lib/codex-video-route.mjs', 'scripts/tools/lib/provider-budget-policy.ts',
 'scripts/acceptance/lib/live/edit-canonical-budget.mjs',
];
const video=[...handoff, 'scripts/tools/edit-rhythm.mts','scripts/tools/edit-auto.mts','scripts/tools/edit-probe.mts','scripts/tools/edit-verify.mts','scripts/tools/edit-assemble.mts','scripts/tools/edit-subtitle.mts','scripts/tools/lib/edit-rhythm-media.mts','docs/video-edit-rhythm-director.md','scripts/tools/edit-post.mts','scripts/tools/edit-cover.mts','scripts/tools/edit-package.mts','scripts/tools/lib/edit-rhythm.mts','scripts/tools/lib/frame-scan.mts','scripts/tools/lib/delivery-forms.mts'];
const assets=[...shared,...(product.repository.endsWith('/WorkLoom-video-edit')?video:[])],hash=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
function temp(t){const directory=mkdtempSync(path.join(tmpdir(),'post runtime 中文 空格-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));return directory;}
const program=(file,args,options={})=>spawnSync(file,args,{cwd:root,encoding:'utf8',timeout:60000,maxBuffer:8*1024*1024,...options});

test('installed runtime preserves the actual quality, entity and rhythm dependency paths and module imports',async t=>{
 let destination=temp(t);
 if(existsSync(path.join(root,'scripts/product-runtime-assets.mjs'))){
  const {isRuntimeSource}=await import('./product-runtime-assets.mjs');
  for(const rel of assets){assert.equal(isRuntimeSource(rel,{includePlatformOps:false}),true,rel);assert.ok(existsSync(path.join(root,rel)),rel);}
  copyRuntimeSources(root,destination,assets);
 }else{
  for(const rel of ['scripts/pack-macos.sh','scripts/pack-windows.sh','scripts/pack-electron-payload.sh']){
   destination=temp(t);
   const text=readFileSync(path.join(root,rel),'utf8'),block=text.match(/# VIDEO_POST_RUNTIME_ASSETS:BEGIN\n([\s\S]*?)# VIDEO_POST_RUNTIME_ASSETS:END/u)?.[1];
   assert.ok(block,rel);const result=program('bash',['-eu','-c',`R="$1"\n${block}`, 'post-runtime-block',destination]);assert.equal(result.status,0,result.stderr||result.stdout);
   assert.ok(Number(result.stdout.match(/(\d+) 张原始摄影技能卡/u)?.[1])>=203, rel);
   const reader=text.match(/# VIDEO_WORKBENCH_ASSETS:BEGIN\n([\s\S]*?)# VIDEO_WORKBENCH_ASSETS:END/u)?.[1];
   assert.ok(reader,rel);
   const staged=program('bash',['-eu','-c',`R="$1"\n${reader}`, 'workbench-block',destination]);
   assert.equal(staged.status,0,staged.stderr||staged.stdout);
   for(const ref of assets)assert.equal(hash(path.join(destination,ref)),hash(path.join(root,ref)),`${rel}: ${ref}`);
  }
 }
 const dependencies = [
  'product.manifest.json', 'package.json', 'tsconfig.base.json',
  'packages/video-studio', 'packages/shared', 'packages/base', 'packages/pipeline-control', 'packages/video-pipeline',
  'apps/server/src/video', 'apps/server/package.json',
  'bundles/ai-video/connectors','bundles/ai-video/presets',
  'bundles/geo-growth/agent-capabilities.json','bundles/geo-growth/capabilities',
  'scripts/tools/full-chain-film.mts','scripts/tools/compose-film.mts','scripts/tools/film-voice-artifact.ts',
 ];
 if(existsSync(path.join(root,'bundles/ai-video/library/root-list.mjs')))dependencies.push('bundles/ai-video/library/root-list.mjs');
 if(product.repository.endsWith('/WorkLoom-video-edit'))dependencies.push('bundles/ai-video/library/media-catalog/media-catalog.json');
 copyRuntimeSources(root,destination,dependencies);
 // Local copies only. A node_modules symlink back to the developer tree
 // would make missing package sources and vendor modules look healthy.
 const versions=JSON.parse(readFileSync(path.join(root,'.workloom-runtime-deps/package.json'))).dependencies;
 function installModule(name, parent, direct = false) {
  const from = realpathSync(path.join(parent,'node_modules',name));
  if (direct) assert.equal(JSON.parse(readFileSync(path.join(from,'package.json'))).version, versions[name], name);
  cpSync(from,path.join(destination,'node_modules',name),{recursive:true,dereference:true,
   filter:file=>path.basename(file)!=='node_modules'});
  return from;
 }
 const tsx=installModule('tsx',root,true);
 const esbuild=installModule('esbuild',path.dirname(path.dirname(tsx)));
 installModule('@esbuild/'+process.platform+'-'+process.arch,path.dirname(path.dirname(esbuild)));
 installModule('yaml',root,true);
 for (const name of ['zod','tokenizers']) installModule(name,path.join(root,'packages/base'),true);
 registerWorkspaceModules(destination);
 const env={PATH:process.env.PATH, HOME:destination, TMPDIR:destination, SYSTEMROOT:process.env.SYSTEMROOT, LLM_PROVIDER:'mock'};
 const run=(args)=>program(process.execPath,args,{cwd:destination,env});
 const plain=run(['--input-type=module','-e',`
  import assert from 'node:assert/strict';
  import { filmClock } from './bundles/ai-video/connectors/post-bridge/film-clock.mjs';
  import { assignedProcessor, cutPairs } from './scripts/tools/lib/film-evidence.mjs';
  import { inspectGenerationManifest } from './scripts/tools/generation-quality.mjs';
  const clock=filmClock([5,7,10,5,3],24);
  assert.equal(clock.programmeFrames,720);
  assert.equal(assignedProcessor('color').role,'colorist');
  assert.equal(assignedProcessor('bgm').role,'bgm-composer');
  assert.equal(typeof inspectGenerationManifest,'function');
  assert.equal(cutPairs({artifacts:[{id:'master',expectedFrames:720}],frameContract:clock,
   sources:clock.shots.map((_,i)=>({id:String(i)}))}).length,4);
 `]);
 assert.equal(plain.status,0,plain.stderr);
 // Readback runs through the installed agent without the TypeScript loader.
 // A malformed legacy receipt must reach generation-quality and fail there.
 mkdirSync(path.join(destination,'delivery'));
 writeFileSync(path.join(destination,'delivery/pack-delivery-manifest.json'),JSON.stringify({projectId:'pack'}));
 const inspection=program(process.execPath,['scripts/workloom-agent.mjs','invoke','growth.video.post.quality','--input-file','-'],
  {env,cwd:destination,input:JSON.stringify({projectId:'pack',outDir:'delivery',kind:'generation'})});
 assert.notEqual(inspection.status,0);
 assert.match(inspection.stderr,/清单缺当前生成加工契约/u);
 const studio=run(['--import','tsx','--input-type=module','-e',String.raw`
  import assert from 'node:assert/strict';
  import {randomBytes} from 'node:crypto';
  import {readFileSync} from 'node:fs';
  import {resolve} from 'node:path';
  import YAML from 'yaml';
  import {selectBgmForPost} from './scripts/tools/lib/bgm-post-selection.mts';
  import {verifiedCinematicRegistry,planCinematicSkills,installVendorPhase3FusionBridge} from '@hyperreality/video-studio';
  import {acquireVendorRequirementEntry} from './packages/video-studio/src/vendor-requirement-entry.ts';
  import {readProjectDelivery} from './scripts/tools/lib/service-film-workflow.mjs';
  import {verifyServiceSignature,hasCinematographyProof} from './scripts/tools/lib/service-film-receipt.mts';
  import {renderSigningReadiness,signServiceSources,signCinematography} from './apps/server/src/video/render-signing.ts';
  await import('./scripts/tools/lib/provider-budget-policy.ts');
  const composer=YAML.parse(readFileSync('bundles/ai-video/presets/bgm-composer.yml','utf8'));
  assert.equal(composer.preset_key,'bgm-composer');
  for(const name of ['bgmread.brief','bgmread.library','bgmwrite.mix'])assert.ok(composer.tools.some(tool=>tool.name===name),name);
  assert.ok(composer.tools.every(tool=>!['bgmwrite.compose','bgmwrite.best'].includes(tool.name)));
  assert.deepEqual(composer.write_back,['bgmwrite.mix']);
  await assert.rejects(selectBgmForPost({promptText:'日出海面，配乐轻快',durationSec:5,trackId:'missing-track'}),/BGM_NO_AUTHORIZED_TRACK/u);
  const secret={WORKLOOM_RENDER_SIGNING_SECRET:randomBytes(32).toString('hex')};
  const {publicKey}=renderSigningReadiness(secret);
  const receipt=signServiceSources(secret,{schemaVersion:'workloom.service-film-sources/v1',projectId:'pack'});
  const bytes=Buffer.from(JSON.stringify(receipt)+'\n');
  assert.equal(verifyServiceSignature(bytes,publicKey).projectId,'pack');
  const trace=[{shotId:'s1',status:'unverified'}],signature=signCinematography(secret,receipt,trace);
  assert.equal(hasCinematographyProof(bytes,publicKey,trace,signature),true);
  assert.equal(hasCinematographyProof(bytes,publicKey,[],signature),false);
  assert.equal(typeof readProjectDelivery,'function');
  let entry;
  try { entry=acquireVendorRequirementEntry(resolve('vendor/supermickey/hyperreality-system/index.js')); }
  catch (error) { console.error(error.cause||error); throw error; }
  assert.equal(typeof entry.exports.HyperrealitySystem,'function');
  entry.release();
  const uninstall=installVendorPhase3FusionBridge();
  try {
   const {router}=verifiedCinematicRegistry();
   const [plan]=(await planCinematicSkills([{shotId:'s1',duration:6,mood:'静谧',genre:'documentary',fields:{
    scene:'清晨的山谷空镜',camera_movement:'固定低机位，焦点锁定近处。',
    action:'阵风从左向右掠过，树叶翻起露出叶背，再顺着风向落回原处。',composition:'近景保留前景。',
   }}],{},router)).values();
   assert.ok(plan.directives.length>0);
   assert.ok(plan.directives.every(d=>d.instruction && d.techniqueHash));
  } finally { uninstall(); }
  console.log('STUDIO_INSTALLED_OK');
 `]);
 assert.equal(studio.status,0,studio.stderr||studio.stdout);
 assert.match(studio.stdout,/STUDIO_INSTALLED_OK/);
 if(product.repository.endsWith('/WorkLoom-video-edit')){
  const review=run(['--import','tsx','scripts/tools/control-review.mjs']);
  assert.equal(review.status,1,review.stderr);
  assert.deepEqual(JSON.parse(review.stderr),{error:'CONTROL_ARGUMENTS_REQUIRED',automaticApproval:false});
  // Use only installed code, a local plan and the shipped model catalog.
  const example=readFileSync(path.join(root,'docs/examples/edit-control-plan.json'));
  writeFileSync(path.join(destination,'plan.json'),example);
  const preview=run(['--import','tsx','scripts/tools/edit-control-preview.mjs','plan.json']);
  assert.equal(preview.status,0,preview.stderr);
  const result=JSON.parse(preview.stdout);
  assert.equal(result.preview,true);
  assert.equal(result.approved,false);
  assert.equal(result.dispatched,false);
  assert.deepEqual(result.shots.map(shot=>shot.shotId),JSON.parse(example).shots.map(shot=>shot.shotId));
 }
 const film=run(['--import','tsx','scripts/tools/full-chain-film.mts','--subtitle-persistent-text=']);
 assert.equal(film.status,1,film.stderr);
 assert.match(film.stderr,/PERSISTENT_SUBTITLE_TEXT_REQUIRED/);
 const compose=run(['--import','tsx','scripts/tools/compose-film.mts']);
 assert.equal(compose.status,1,compose.stderr);
 assert.match(compose.stderr,/需要 --clips/u);
 for (const ref of ['.git','vendor/supermickey/output','vendor/supermickey/cache','vendor/supermickey/hyperreality-system/assets',
  'vendor/supermickey/hyperreality-system/.env','vendor/supermickey/hyperreality-system/tests']) {
  assert.equal(existsSync(path.join(destination,ref)),false,ref);
 }
 const modules=shared.filter(ref=>ref.startsWith('scripts/tools/lib/') || ref==='scripts/live2d-runtime.mjs').concat(['scripts/tools/generation-quality.mjs','scripts/tools/rhythm-edit.mts','bundles/ai-video/connectors/color-bridge/entity-post.mjs','bundles/ai-video/connectors/post-bridge/rhythm-post.mjs']);
 if(product.repository.endsWith('/WorkLoom-video-edit'))modules.push('scripts/tools/lib/edit-rhythm-media.mts','packages/video-studio/src/edit/rhythm-director.ts','packages/video-studio/src/edit/rhythm-auto.ts');
 const code=modules.map(ref=>`await import(${JSON.stringify(pathToFileURL(path.join(destination,ref)).href)});`).join('\n');
 const imported=run(['--import','tsx','--input-type=module','-e',code]);assert.equal(imported.status,0,imported.stderr||imported.stdout);
 for(const ref of assets)assert.equal(hash(path.join(destination,ref)),hash(path.join(root,ref)),ref);
 if(product.repository.endsWith('/WorkLoom-video-edit')){
  for(const cli of ['edit-rhythm.mts','edit-auto.mts','edit-subtitle.mts','edit-post.mts']){
   const ran=run(['--import','tsx',path.join(destination,'scripts/tools',cli)]);
   assert.equal(ran.status,1,ran.stderr);assert.match(ran.stderr,/用法/);assert.doesNotMatch(ran.stderr,/ERR_MODULE_NOT_FOUND/);
  }
 }
 assert.equal(existsSync(path.join(destination,'work')),false);assert.equal(existsSync(path.join(destination,'outputs')),false);
});

test('manual post runtime blocks fail if a required processor is missing after copy',t=>{
 if(existsSync(path.join(root,'scripts/product-runtime-assets.mjs'))) {
  const bundle=JSON.parse(readFileSync(path.join(root,'bundles/ai-video/bundle.json')));
  for(const ref of ['connectors/post-bridge/quality-gate.mjs','connectors/post-bridge/rhythm-post.mjs','connectors/color-bridge/entity-post.mjs'])assert.ok(bundle.workloom.provides.connectors.includes(ref));
  return;
 }
 const destination=temp(t),text=readFileSync(path.join(root,'scripts/pack-electron-payload.sh'),'utf8'),block=text.match(/# VIDEO_POST_RUNTIME_ASSETS:BEGIN\n([\s\S]*?)# VIDEO_POST_RUNTIME_ASSETS:END/u)[1];
 // Execute the real guard after a real copy, deleting one copied file between the two operations.
 const changed=block.replace('for post_runtime_asset in', 'rm "$R/scripts/tools/generation-quality.mjs"\nfor post_runtime_asset in');
 const result=program('bash',['-eu','-c',`R="$1"\n${changed}`,'post-runtime-missing',destination]);assert.notEqual(result.status,0);assert.match(result.stdout,/generation-quality\.mjs/u);
 assert.equal(existsSync(path.join(destination,'scripts/tools/generation-quality.mjs')),false);
});

test('packaging excludes runtime state and refuses undeclared links, missing source cards or stale compiled views', t => {
 const source=temp(t),destination=temp(t);
 const system='vendor/supermickey/hyperreality-system';
 const cards=path.join(source,system,'skills/好莱坞工业电影技能工厂/技能系列/镜头级专项');
 const compilerView=path.join(source,system,'skills/hollywood-cinematography/skills-compiled.json');
 packVideoStudio(root,source);
 for (const ref of ['output/session.js','engines/cache/session.js','engines/memory.json','assets/demo.png','.env']) {
  const file=path.join(source,system,ref);
  mkdirSync(path.dirname(file),{recursive:true});
  writeFileSync(file,'fixture');
 }
 assert.ok(packVideoStudio(source,destination).cards>=203);
 for (const ref of ['output/session.js','engines/cache/session.js','engines/memory.json','assets/demo.png','.env'])
  assert.equal(existsSync(path.join(destination,system,ref)),false,ref);
 const suspect=path.join(source,system,'engines/unreviewed.js');
 symlinkSync(compilerView,suspect);
 assert.throws(()=>packVideoStudio(source,destination),/STUDIO_SOURCE_LINK/);
 rmSync(suspect);
 writeFileSync(compilerView,'{}');
 assert.throws(()=>packVideoStudio(source,destination),/SKILL_INDEX_STALE/);
 rmSync(path.join(cards,readdirSync(cards).find(file=>file.endsWith('.md'))));
 assert.throws(()=>packVideoStudio(source,destination),/STUDIO_CARD_SET_MISMATCH/);
});
