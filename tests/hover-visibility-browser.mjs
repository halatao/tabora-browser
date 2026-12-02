import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {build} from 'esbuild';
import {chromium} from 'playwright';

const bundle=await build({entryPoints:['src/extension/sensor.ts'],bundle:true,write:false,format:'iife',platform:'browser'});
const server=createServer((request,response)=>response.end(`<!doctype html><style>.actions{opacity:0}</style><body>
<article aria-label="Attachment"><pre>Task description</pre><div class="actions"><button aria-label="Remove message attachment" onclick="this.closest('article').dataset.removed='true'">Delete</button></div></article>
<button>Other action</button>`));
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let browser;
try{
  browser=await chromium.launch({headless:true});const page=await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.addScriptTag({content:bundle.outputFiles[0].text});
  const origin=new URL(page.url()).origin;
  const result=await page.evaluate(async({origin})=>{
    const call=input=>globalThis.__taboraOperation({...input,origin,sessionId:'hover-visibility'});
    const before=await call({op:'observe',limit:100});
    // CSS transitions and CSSOM edits can change visibility without a DOM mutation.
    document.styleSheets[0].cssRules[0].style.opacity='1';
    const after=await call({op:'observe',limit:100});
    return {before,after};
  },{origin});
  assert(!result.before.snapshot.targets.some(t=>t.name==='Remove message attachment'));
  const remove=result.after.snapshot.targets.find(t=>t.name==='Remove message attachment');
  assert(remove,'A newly visible attachment action must not reuse hidden metadata');
  const clicked=await page.evaluate(async({origin,snapshotId,targetId})=>globalThis.__taboraOperation({op:'action',origin,sessionId:'hover-visibility',snapshotId,action:{type:'click',targetId,backend:'dom'}}),{origin,snapshotId:result.after.snapshot.snapshotId,targetId:remove.id});
  assert.equal(clicked.dispatch,'sent');assert.equal(await page.locator('article').getAttribute('data-removed'),'true');
  const hidden=await page.evaluate(async({origin})=>{
    await globalThis.__taboraOperation({op:'observe',origin,sessionId:'hover-visibility',limit:100});
    document.styleSheets[0].cssRules[0].style.opacity='0';
    return globalThis.__taboraOperation({op:'observe',origin,sessionId:'hover-visibility',limit:100});
  },{origin});
  assert(!hidden.snapshot.targets.some(t=>t.name==='Remove message attachment'),'Hidden actions must disappear immediately as well');
  console.log('PASS: CSS-only attachment action visibility invalidates metadata in both directions; accessible name and guarded click work.');
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
