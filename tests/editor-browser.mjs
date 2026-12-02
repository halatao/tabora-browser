import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdir,mkdtemp,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {chromium} from 'playwright';
import {build} from 'esbuild';

// Persist the editor's application model, not its DOM. Like Slate, this fixture
// accepts beforeinput and re-renders from its own model after every edit/save.
let saved='Původní první řádek\nDruhý řádek';
const html=`<!doctype html><meta charset="utf-8"><style>[contenteditable]{white-space:pre-wrap;min-height:80px;border:1px solid;padding:8px}</style>
<div role="textbox" aria-label="Controlled editor" contenteditable="true"></div>
<input aria-label="Plain input"><button id="save">Save</button><output id="status"></output>
<script>
const editor=document.querySelector('[contenteditable]');
let model,blocked=false;
const render=()=>{editor.textContent=model;};
fetch('/value').then(r=>r.json()).then(value=>{model=value;render();document.querySelector('#status').textContent='Ready';});
editor.addEventListener('beforeinput',event=>{
  if(!event.isTrusted||event.inputType!=='insertText')return;
  event.preventDefault();if(blocked)return;
  const selection=getSelection(),range=selection.getRangeAt(0),prefix=document.createRange();
  prefix.selectNodeContents(editor);prefix.setEnd(range.startContainer,range.startOffset);
  const start=prefix.toString().length,end=start+range.toString().length;
  model=model.slice(0,start)+(event.data??'')+model.slice(end);render();
});
document.querySelector('#save').onclick=async()=>{
  render();await fetch('/value',{method:'POST',body:JSON.stringify(model)});
  document.querySelector('#status').textContent='Saved';
};
window.blockInput=()=>{blocked=true;};
</script>`;
const server=createServer(async(request,response)=>{
  if(request.url==='/value'){
    response.setHeader('content-type','application/json');
    if(request.method==='POST'){let body='';for await(const chunk of request)body+=chunk;saved=JSON.parse(body);}
    response.end(JSON.stringify(saved));
  }else{response.setHeader('content-type','text/html; charset=utf-8');response.end(html);}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin='http://127.0.0.1:'+server.address().port;
await mkdir('.test-state',{recursive:true});
const directory=await mkdtemp(path.resolve('.test-state/editor-')),extension=path.join(directory,'extension');
await mkdir(extension);
// Test the production capability session and Chrome Input in an isolated extension.
// No native messaging host, registry changes, user profile or installed broker is used.
await build({entryPoints:['src/extension/sensor.ts'],bundle:true,format:'iife',platform:'browser',outfile:path.join(extension,'sensor.js')});
await build({stdin:{contents:"import {createCapabilitySession} from './src/extension/v2-session.ts'; globalThis.makeSession=createCapabilitySession;",resolveDir:process.cwd()},bundle:true,format:'esm',platform:'browser',outfile:path.join(extension,'editor-test.js')});
await writeFile(path.join(extension,'manifest.json'),JSON.stringify({manifest_version:3,name:'Editor regression',version:'1.0',permissions:['tabs','scripting','webNavigation','debugger'],host_permissions:['http://127.0.0.1/*'],background:{service_worker:'editor-test.js',type:'module'}}));
let context;
const watchdog=setTimeout(()=>{console.error('Editor integration timed out');process.exit(1);},120000);
try{
  context=await chromium.launchPersistentContext(path.join(directory,'chromium'),{channel:'chromium',headless:true,args:[`--disable-extensions-except=${extension}`,`--load-extension=${extension}`]});
  const worker=context.serviceWorkers()[0]??await context.waitForEvent('serviceworker');
  const page=await context.newPage();await page.goto(origin);
  const sessionId='controlled-editor-regression';
  async function bind(){return worker.evaluate(async origin=>{
    globalThis.editorSession?.invalidate();
    const tab=(await chrome.tabs.query({})).find(tab=>tab.url===origin+'/');
    const frame=(await chrome.webNavigation.getAllFrames({tabId:tab.id})).find(frame=>frame.frameId===0);
    const binding={tabId:tab.id,documentId:frame.documentId,origin};
    globalThis.editorSession=globalThis.makeSession('controlled-editor-regression',()=>binding,()=>({mode:'safe',vaultEnabled:false}),async tabId=>{if(tabId!==tab.id)throw Error('wrong_test_tab');},()=>0,()=>[],async()=>binding,()=>false);
    return binding;
  },origin);}
  let opened=await bind();
  async function tool(name,args={},expected){
    const data=await worker.evaluate(async({name,args})=>{
      try{return await globalThis.editorSession.command(name.replace('browser_',''),{frameId:0,cursor:0,limit:100,...args});}
      catch(error){return {error:true,code:error.code??error.message};}
    },{name,args});
    if(expected){assert(data.error,JSON.stringify(data));assert.equal(data.code,expected);}
    else assert(!data.error,JSON.stringify(data));return data;
  }
  await page.waitForFunction(()=>document.querySelector('#status').textContent==='Ready');
  async function act(action,expected){
    const observation=await tool('browser_state',{sessionId});
    const target=observation.snapshot.targets.find(target=>target.name===(action.name??'Controlled editor')&&target.kind===(action.name==='Save'?'button':'textbox'));
    assert(target,JSON.stringify(observation.snapshot.targets));
    const {name,...operation}=action;if(operation.type==='replace')operation.backend??='native';
    const plan=await tool('browser_plan',{sessionId,stateVersion:observation.stateVersion,action:{...operation,targetId:target.id}});
    return tool('browser_commit',{sessionId,stateVersion:plan.stateVersion,actionId:plan.actionId},expected);
  }
  async function persist(expected){
    await page.getByRole('button',{name:'Save',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('#status').textContent==='Saved');
    assert.equal(saved,expected,'Save must use the application model, not only changed DOM');
    await page.reload();await page.waitForFunction(()=>document.querySelector('#status').textContent==='Ready');
    assert.equal(await page.getByRole('textbox',{name:'Controlled editor'}).innerText(),expected);
    opened=await bind();
  }
  const text='CRM-006 – Kalendář ❤️\nhttps://example.test/task\nPříliš žluťoučký kůň <img src=x onerror=alert(1)>';
  const filled=await act({type:'fill',backend:'native',value:text});assert.equal(filled.action.outcome,'verified',JSON.stringify(filled));
  assert.equal(await page.locator('[contenteditable] img').count(),0);await persist(text);
  const start=text.indexOf('Kalendář'),changed=text.replace('Kalendář','Google Kalendář');
  const replaced=await act({type:'replace',start,end:start+'Kalendář'.length,text:'Google Kalendář'});assert.equal(replaced.action.outcome,'verified',JSON.stringify(replaced));await persist(changed);
  const appended=changed+'\nCRM-007 – Gmail\nCRM-008 – SMS';
  const appendedResult=await act({type:'replace',start:changed.length,end:changed.length,text:appended.slice(changed.length)});assert.equal(appendedResult.action.outcome,'verified',JSON.stringify(appendedResult));await persist(appended);
  const deleted=await act({type:'replace',start:0,end:appended.indexOf('\n'),text:''});assert.equal(deleted.action.outcome,'verified',JSON.stringify(deleted));await persist(appended.slice(appended.indexOf('\n')));
  const empty=await act({type:'fill',backend:'native',value:''});assert.equal(empty.action.outcome,'verified',JSON.stringify(empty));await persist('');
  const plain=await act({type:'fill',name:'Plain input',backend:'native',value:'Unchanged input support'});assert.equal(plain.action.outcome,'verified');
  await act({type:'fill',backend:'dom',value:'Must not change only the DOM'},'native_backend_required');assert.equal(saved,'');
  await page.evaluate(()=>window.blockInput());
  const blocked=await act({type:'fill',backend:'native',value:'Rejected by application'});assert.equal(blocked.action.outcome,'unknown',JSON.stringify(blocked));await persist('');
  // An unrelated user moving the selection must invalidate the prepared range.
  const observation=await tool('browser_state',{sessionId}),editor=observation.snapshot.targets.find(target=>target.name==='Controlled editor');
  const sensor=payload=>worker.evaluate(async({tabId,documentId,payload})=>{
    const results=await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},world:'ISOLATED',func:input=>globalThis.__taboraOperation(input),args:[payload]});return results[0].result;
  },{tabId:opened.tabId,documentId:observation.binding.documentId,payload:{origin,sessionId,documentToken:observation.snapshot.provenance.documentToken,...payload}});
  const prepared=await sensor({op:'native_prepare',snapshotId:observation.snapshot.snapshotId,action:{type:'fill',backend:'native',targetId:editor.id,value:'No drift'}});assert(prepared.ok,JSON.stringify(prepared));
  await page.evaluate(()=>getSelection().removeAllRanges());
  const drift=await sensor({op:'native_validate',leaseId:prepared.leaseId});assert.equal(drift.code,'selection_changed',JSON.stringify(drift));
  await page.getByRole('textbox',{name:'Controlled editor'}).evaluate(el=>el.setAttribute('aria-readonly','true'));
  await act({type:'fill',backend:'native',value:'Must stay readonly'},'field_readonly');
  await page.getByRole('textbox',{name:'Controlled editor'}).evaluate(el=>{el.removeAttribute('aria-readonly');el.innerHTML='<span data-private>Secret child</span>';});
  const privateState=await tool('browser_state',{sessionId}),privateEditor=privateState.snapshot.targets.find(target=>target.name==='Controlled editor');
  await tool('browser_plan',{sessionId,stateVersion:privateState.stateVersion,action:{type:'fill',backend:'native',targetId:privateEditor.id,value:'Must not replace a private child'}},'sensitive_or_unsupported_field');
  await page.getByRole('textbox',{name:'Controlled editor'}).evaluate(el=>{
    const plain=el.cloneNode(false);plain.innerHTML='<p>Old first paragraph</p><p>Old second paragraph</p>';el.replaceWith(plain);
  });
  const paragraph=await act({type:'replace',start:0,end:19,text:'Nový první odstavec'});assert.equal(paragraph.action.outcome,'verified',JSON.stringify(paragraph));
  assert.equal(await page.getByRole('textbox',{name:'Controlled editor'}).innerText(),'Nový první odstavec\n\nOld second paragraph');
  const plainText=await page.getByRole('textbox',{name:'Controlled editor'}).innerText();
  const multiline=await act({type:'replace',backend:'dom',start:0,end:plainText.length,text});assert.equal(multiline.action.outcome,'verified',JSON.stringify(multiline));
  assert.equal(await page.getByRole('textbox',{name:'Controlled editor'}).innerText(),text);
  await worker.evaluate(()=>globalThis.editorSession.invalidate());
  console.log('PASS: trusted beforeinput updates the application model; multiline/Unicode/literal markup, partial edit, append, deletion, empty fill, save/reload, ordinary inputs/paragraphs, rejected input, readonly/private fields and selection drift');
}finally{
  clearTimeout(watchdog);await context?.close().catch(()=>{});
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
}
