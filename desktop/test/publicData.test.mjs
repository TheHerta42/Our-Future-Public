import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir,mkdtemp,rm,writeFile,readdir,readFile } from 'node:fs/promises';
import profile from '../publicData.cjs';

test('public launch never imports an adjacent database, user settings or prior directory grants',async t=>{
  const base=await mkdtemp(join(tmpdir(),'public-data-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const root=join(base,'install');
  const env={APPDATA:join(base,'profile')};
  const old=join(base,'backend','data');
  await mkdir(root);
  await mkdir(old,{recursive:true});
  for (const suffix of ['','.integrations.json','.codex.json','.gemini-web.json','.codex.directory-grants.json'])
    await writeFile(join(old,'hub.sqlite'+suffix),'do not import');
  const paths=profile.paths(root,env);
  assert.equal(paths.target,join(env.APPDATA,'our-future-public-desktop','data','hub.sqlite'));
  await profile.prepareDesktop(root,null,env);
  assert.deepEqual(await readdir(paths.folder),[]);
  await writeFile(paths.target,'existing public profile');
  await profile.prepareDesktop(root,null,env);
  assert.equal(await readFile(paths.target,'utf8'),'existing public profile');
  assert.deepEqual(await readdir(paths.folder),['hub.sqlite']);
});
