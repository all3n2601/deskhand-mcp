#!/usr/bin/env node
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {fileURLToPath} from "node:url";
import vm from "node:vm";
import {test} from "node:test";

const source=readFileSync(fileURLToPath(new URL('../chrome-extension/draft-preservation-core.js',import.meta.url)),'utf8');
const context=vm.createContext({URL,Date,crypto:{randomUUID:()=>"fixture-preservation"}});
vm.runInContext(source,context);
const API=context.DeskhandDraftPreservation;
const plain=value=>JSON.parse(JSON.stringify(value));

function fixture(options={}) {
  const tabs=new Map([[10,{id:10,windowId:1,groupId:7,url:'https://careers.example/apply/42',status:'complete'}]]);
  const owner=new Map([[10,'taskA']]);
  const state={tabs:new Set([10]),adopted:new Set(options.adopted?[10]:[]),groupId:7};
  const storage={}; const calls=[]; const attached=new Set([10]);
  let released=false; let gets=0;
  const chrome={storage:{session:{
    async set(value){calls.push('storage.set');if(options.setFails)throw Error('storage unavailable');Object.assign(storage,plain(value));if(options.onStore)options.onStore({storage,owner});},
    async get(key){calls.push('storage.get');if(options.getFails)throw Error('storage unreadable');if(options.onRead)options.onRead({storage,key});return key in storage?{[key]:storage[key]}:{};},
  }},tabs:{
    async get(id){
      gets++;calls.push('tabs.get');
      if(options.onGet)options.onGet({gets,tabs,owner,state});
      if(released&&options.finalGetFails)throw Error('transport unavailable');
      if(!tabs.has(id))throw Error('no tab');return {...tabs.get(id)};
    },
    async query(){if(options.queryFails)throw Error('query unavailable');return [...tabs.values()];},
    async ungroup(id){calls.push('ungroup');tabs.get(id).groupId=-1;},
    remove(){throw Error('must never close tabs');},update(){throw Error('must never navigate/activate tabs');},
  }};
  const assertOwned=(client,id)=>{if(owner.get(id)!==client)throw Error('wrong owner');};
  const core=API.create({chrome,assertOwned,clientState:()=>state,
    forgetTab(client,id){assertOwned(client,id);calls.push('forget');state.tabs.delete(id);state.adopted.delete(id);owner.delete(id);attached.delete(id);released=true;},
    async persistOwnedState(){calls.push('persist');if(options.persistFails)throw Error('ordinary persistence failed');},
    agentInputAt:{delete(id){calls.push('input.delete');assert.equal(id,10);}},
    async hideCursor(){calls.push('cursor');if(options.cursorFails)throw Error('cursor cleanup failed');},
    async detachTab(id){calls.push('detach');assert.ok(attached.has(id),'detach must precede forgetTab');attached.delete(id);return options.detachFalse?false:true;},
    async unmarkTab(){calls.push('unmark');if(options.closeDuringCleanup)tabs.delete(10);},
    now:()=>100,newId:()=>"preservation-1",
  });
  return {core,tabs,owner,state,storage,calls,attached,chrome};
}

test('preserve durably records then detaches/releases without navigation or closure',async()=>{
 const f=fixture();const result=await f.core.preserve('taskA',10);
 assert.equal(result.status,'preserved');assert.equal(result.ownershipReleased,true);assert.equal(result.pageDraftSaved,'unverified');
 assert.equal(result.resumeUrl,'https://careers.example/apply/42');assert.ok(f.tabs.has(10));assert.equal(f.owner.has(10),false);
 assert.equal(f.state.groupId,null);assert.equal(f.tabs.get(10).groupId,-1);
 assert.ok(f.calls.indexOf('storage.set')<f.calls.indexOf('forget'));
 assert.ok(f.calls.indexOf('storage.get')<f.calls.indexOf('forget'));
 assert.ok(f.calls.indexOf('detach')<f.calls.indexOf('forget'));
 assert.equal((await f.core.readMarker(10)).tabId,10);
});
test('adopted user tab keeps its grouping',async()=>{
 const f=fixture({adopted:true});const result=await f.core.preserve('taskA',10);
 assert.equal(result.status,'preserved');assert.equal(result.adoptedBeforePreserve,true);
 assert.equal(f.tabs.get(10).groupId,7);assert.ok(!f.calls.includes('ungroup'));
});
test('agent tab moved into another group is not ungrouped',async()=>{
 const f=fixture();f.tabs.get(10).groupId=99;await f.core.preserve('taskA',10);assert.ok(!f.calls.includes('ungroup'));assert.equal(f.tabs.get(10).groupId,99);
});
test('wrong owner fails before reading or storing anything',async()=>{
 const f=fixture();await assert.rejects(()=>f.core.preserve('peer',10),/wrong owner/);assert.equal(f.calls.length,0);
});
test('ownership changed during tab preflight fails without a marker',async()=>{
 const f=fixture({onGet({owner}){owner.set(10,'peer');}});
 await assert.rejects(()=>f.core.preserve('taskA',10),/wrong owner/);assert.equal(Object.keys(f.storage).length,0);assert.ok(!f.calls.includes('forget'));
});
test('storage write failure does not claim preservation or release ownership',async()=>{
 const f=fixture({setFails:true});await assert.rejects(()=>f.core.preserve('taskA',10),/storage unavailable/);assert.equal(f.owner.get(10),'taskA');assert.ok(!f.calls.includes('forget'));
});
test('storage read failure propagates so restore/cleanup can fail closed',async()=>{
 const f=fixture({getFails:true});await assert.rejects(()=>f.core.readMarker(10),/storage unreadable/);
 await assert.rejects(()=>f.core.preserve('taskA',10),/storage unreadable/);assert.equal(f.owner.get(10),'taskA');assert.ok(!f.calls.includes('forget'));
});
test('missing marker is null but corrupt marker is not treated as absent',async()=>{
 const f=fixture();assert.equal(await f.core.readMarker(10),null);f.storage[API.markerKey(10)]={version:1,tabId:10};
 await assert.rejects(()=>f.core.readMarker(10),/invalid/);
});
test('normal persistence failure after marker preserves transfer with warning',async()=>{
 const f=fixture({persistFails:true});const result=await f.core.preserve('taskA',10);
 assert.equal(result.status,'preserved');assert.equal(result.ownershipReleased,true);assert.equal(result.durabilityVerified,true);
 assert.match(result.cleanupWarnings.join(' '),/persistence failed/);assert.ok(await f.core.readMarker(10));
});
test('cleanup failures are warnings without losing preservation',async()=>{
 const f=fixture({cursorFails:true,detachFalse:true});const result=await f.core.preserve('taskA',10);
 assert.equal(result.status,'preserved');assert.equal(result.cleanupWarnings.length,2);assert.equal(f.owner.has(10),false);
});
test('post-release transport uncertainty does not pretend tab closure',async()=>{
 const f=fixture({finalGetFails:true,queryFails:true});const result=await f.core.preserve('taskA',10);
 assert.equal(result.status,'preservation_unverified');assert.equal(result.ownershipReleased,true);assert.equal(result.durabilityVerified,true);assert.ok(f.tabs.has(10));
});
test('confirmed missing tab reports tab_gone rather than preserved',async()=>{
 const f=fixture({closeDuringCleanup:true});const result=await f.core.preserve('taskA',10);
 assert.equal(result.status,'tab_gone');assert.equal(result.disposition,'not_open');
});
test('checkpoint metadata excludes userinfo, query and fragment',async()=>{
 const f=fixture();f.tabs.get(10).url='https://user:secret@careers.example/apply/42?token=credential#code';
 const result=await f.core.preserve('taskA',10);assert.equal(result.resumeUrl,'https://careers.example/apply/42');assert.equal(result.resumeUrlRedacted,true);
 assert.doesNotMatch(JSON.stringify(f.storage),/secret|credential|token=|#code/);
 assert.equal(f.tabs.get(10).url,'https://user:secret@careers.example/apply/42?token=credential#code');
});
test('loading tabs disclose checkpoint uncertainty without interrupting navigation',async()=>{
 const f=fixture();Object.assign(f.tabs.get(10),{status:'loading',pendingUrl:'https://careers.example/next'});
 const result=await f.core.preserve('taskA',10);assert.equal(result.status,'preserved');assert.equal(result.pageMayHaveChanged,true);
});
test('release marker survives stale ownership snapshot and explicit re-adoption',async()=>{
 const f=fixture();await f.core.preserve('taskA',10);
 // Integration hook contract: restore and cleanup consult readMarker even if
 // the ordinary ownedState snapshot still lists the old agent-created tab.
 const stale=[10];const close=[];
 for(const id of stale)if(!await f.core.readMarker(id))close.push(id);
 assert.deepEqual(close,[]);
 f.owner.set(10,'newTask');f.state.tabs.add(10);f.state.adopted.add(10);
 assert.ok(await f.core.readMarker(10),'marker retained for tab lifetime');
 assert.ok(f.tabs.has(10));
});
test('invalid tab IDs and non-web resume URLs are not serialized as targets',async()=>{
 const f=fixture();for(const id of [-1,1.5,'10',true])await assert.rejects(()=>f.core.preserve('taskA',id),/tabId/);
 assert.equal(API.safeResumeMetadata({url:'data:text/plain,secret'}).resumeUrl,null);
});


test('marker readback mismatch never releases ownership',async()=>{
 const f=fixture({onRead({storage,key}){if(storage[key])storage[key].preservationId='unexpected-write';}});
 await assert.rejects(()=>f.core.preserve('taskA',10),/not retained/);
 assert.equal(f.owner.get(10),'taskA');assert.ok(!f.calls.includes('forget'));
});
test('ownership drift during durable write leaves peer untouched',async()=>{
 const f=fixture({onStore({owner}){owner.set(10,'peer');}});
 const result=await f.core.preserve('taskA',10);
 assert.equal(result.status,'preservation_unverified');assert.equal(result.ownershipReleased,false);
 assert.equal(f.owner.get(10),'peer');assert.ok(!f.calls.includes('forget'));assert.ok(!f.calls.includes('detach'));
});
test('preserving a tab never changes another owned tab or its group',async()=>{
 const f=fixture();f.tabs.set(11,{id:11,windowId:1,groupId:7,url:'https://careers.example/other'});f.state.tabs.add(11);f.owner.set(11,'taskA');
 await f.core.preserve('taskA',10);
 assert.equal(f.state.groupId,7);assert.equal(f.tabs.get(11).groupId,7);assert.equal(f.owner.get(11),'taskA');
});
