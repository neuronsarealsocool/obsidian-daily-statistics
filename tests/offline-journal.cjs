const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const vm=require('node:vm');const ts=require('typescript');
const modules={};function load(name){if(name==='diff')return require(name);if(modules[name])return modules[name];const exports={};const code=ts.transpileModule(fs.readFileSync('src/data/'+name+'.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;vm.runInNewContext(code,{exports,console,Date,Map,Set,require:n=>load(n.replace('./',''))});return modules[name]=exports;}
const {MobileJournalReader,parseMobileRecord}=load('mobile-journal');const {StatisticsLedger,fingerprint}=load('statistics-ledger');
const uuid=n=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');const device=uuid(999);
function record(n,before,after,iso){const time=Date.parse(iso);return {schema:1,id:uuid(n),deviceId:device,path:'note.md',kind:'edit',previousContent:before,content:after,capturedAt:new Date(time+1000).toISOString(),modifiedAt:time,day:new Date(time+660*60000).toISOString().slice(0,10),offsetMinutes:660,basis:'file-mtime'};}
const measure=text=>({hash:fingerprint(text),count:text.trim()?text.trim().split(/\s+/).length:0});
test('historical additions-only days retain their original totals',()=>{
 const state=StatisticsLedger.create({'2026-11-20':42}),ledger=new StatisticsLedger(state,measure);
 const start=Date.parse('2026-11-30T00:00Z');
 ledger.observe('note.md','one two three four five',start,'baseline');
 ledger.observe('note.md','one',start+1000,'desktop-observed');
 const before=ledger.totals();
 state.additionsFrom=start+2000;
 assert.deepEqual(ledger.totals(),before);
 ledger.observe('note.md','one two',start+3000,'desktop-observed');
 const day=Object.keys(ledger.totals()).find(day=>day!=='2026-11-20');
 assert.equal(ledger.totals()[day],1);
 ledger.observe('note.md','one',start+4000,'desktop-observed');
 assert.equal(ledger.totals()[day],1);
 ledger.observe('note.md','one two three',start+5000,'desktop-observed');
 assert.equal(ledger.totals()[day],3);
 assert.equal(ledger.totals()['2026-11-20'],42);
 const reopened=new StatisticsLedger(JSON.parse(JSON.stringify(state)),measure);
 assert.deepEqual(reopened.totals(),ledger.totals());
});

test('deletions subtract only this note\'s writing today and never delay new typing',()=>{
 const state=StatisticsLedger.create({}),ledger=new StatisticsLedger(state,measure);
 const start=new Date(2026,11,15,10).getTime();
 state.netFrom=start;
 ledger.observe('note.md','old words',start-1000,'baseline');
 ledger.observe('other.md','another note',start,'desktop-observed',0);
 const count=()=>ledger.totals()['2026-12-15'];
 ledger.observe('note.md','old words new text',start+1000,'desktop-observed');
 assert.equal(count(),4);
 ledger.observe('note.md','old words new',start+2000,'desktop-observed');
 assert.equal(count(),3);
 ledger.observe('note.md','',start+3000,'desktop-observed');
 assert.equal(count(),2);
 ledger.observe('note.md','fresh',start+4000,'desktop-observed');
 assert.equal(count(),3);
 ledger.observe('note.md','',start+86400000,'desktop-observed');
 assert.equal(ledger.totals()['2026-12-16'],0);
 assert.equal(count(),3);
});

test('upgrade preserves a manual correction and lets new deletions reduce existing credit',()=>{
 const state=StatisticsLedger.create({}),ledger=new StatisticsLedger(state,measure);
 const day='2026-12-15', start=new Date(2026,11,15,10).getTime();
 state.additionsFrom=start-1000;
 ledger.observe('note.md','one two three four',start,'desktop-observed',0);
 ledger.observe('note.md','one two three',start+1000,'desktop-observed');
 state.manual[day]=-3;
 const before=ledger.totals();
 state.netFrom=start+2000;
 assert.deepEqual(ledger.totals(),before);
 assert.equal(ledger.totals()[day],1);
 ledger.observe('note.md','one',start+3000,'desktop-observed');
 assert.equal(ledger.totals()[day],0);
 ledger.observe('note.md','one two',start+4000,'desktop-observed');
 const reopened=new StatisticsLedger(JSON.parse(JSON.stringify(state)),measure);
 assert.equal(reopened.totals()[day],1);
});

test('a reset takes effect at the time of the correction, not before earlier edits',()=>{
 const state=StatisticsLedger.create({}),ledger=new StatisticsLedger(state,measure);
 const start=Date.now()-1000;
 state.netFrom=start;
 ledger.observe('note.md','one two three',start,'desktop-observed',0);
 const day=state.observations[0].day;
 ledger.setDayCount(day,0);
 assert.equal(ledger.totals()[day],0);
 const time=state.manualAt[day];
 ledger.observe('note.md','one',time+1,'desktop-observed');
 assert.equal(ledger.totals()[day],0);
 ledger.observe('note.md','one two',time+2,'desktop-observed');
 assert.equal(ledger.totals()[day],1);
});

test('late phone deletions are applied in edit order and their desktop copy is not deducted twice',()=>{
 const state=StatisticsLedger.create({}),ledger=new StatisticsLedger(state,measure);
 state.netFrom=Date.parse('2026-12-15T00:00Z');
 const a=record(110,'old','old new text','2026-12-15T00:01Z');
 const b=record(111,'old new text','old new','2026-12-15T00:02Z');
 ledger.import([b],()=>true);
 assert.equal(ledger.totals()[a.day],0);
 ledger.import([a,b],()=>true);
 assert.equal(ledger.totals()[a.day],1);
 ledger.observe('note.md',b.previousContent,b.modifiedAt-2000,'baseline');
 ledger.observe('note.md',b.content,b.modifiedAt,'file-mtime-estimate');
 assert.equal(ledger.totals()[a.day],1);
});

test('phone echoes arriving after a scan do not add or deduct words twice',()=>{
 const state=StatisticsLedger.create({}),ledger=new StatisticsLedger(state,measure);
 const start=Date.parse('2026-12-15T00:00Z');
 state.netFrom=start;
 ledger.observe('note.md','one',start,'baseline');
 ledger.observe('note.md','one two three',start+1000,'desktop-observed');
 ledger.observe('note.md','one two three.',start+2000,'desktop-observed');
 const day=state.observations[0].day;
 const add=record(112,'one','one two three.','2026-12-15T00:00:08Z');
 add.day=day;
 ledger.import([add],()=>true);
 assert.equal(ledger.totals()[day],2);
 ledger.observe('note.md','one two',start+12000,'desktop-observed');
 const remove=record(113,'one two three.','one two','2026-12-15T00:00:28Z');
 remove.day=day;
 ledger.import([remove],()=>true);
 assert.equal(ledger.totals()[day],1);
});

test('future mobile and desktop copies of typing count only once',()=>{
 const start=Date.parse('2026-11-30T00:00Z');
 const state=StatisticsLedger.create({}),ledger=new StatisticsLedger(state,measure);
 ledger.observe('note.md','one',start,'baseline');
 state.additionsFrom=start+100;
 ledger.observe('note.md','one two',start+2000,'desktop-observed');
 ledger.import([record(99,'one','one two','2026-11-30T00:00:02Z')],()=>true);
 assert.equal(ledger.totals()['2026-11-30'],1);
 ledger.import([record(99,'one','one two','2026-11-30T00:00:02Z')],()=>true);
 assert.equal(ledger.totals()['2026-11-30'],1);
});
test('a synced save spanning many keystrokes is not a second copy of the writing',()=>{
 const start=Date.parse('2026-12-14T00:00Z');
 const state=StatisticsLedger.create({}),ledger=new StatisticsLedger(state,measure);
 state.additionsFrom=start-1;
 ledger.observe('note.md','one',start,'baseline');
 for (const [seconds,text] of [[1,'one t'],[10,'one tw'],[23,'one two'],[40,'one two t'],[55,'one two three']]) {
   ledger.observe('note.md',text,start+seconds*1000,'desktop-observed');
 }
 const a=record(101,'one','one two','2026-12-14T00:00:25Z');
 const b=record(102,'one two','one two three','2026-12-14T00:00:56Z');
 a.day=b.day=state.observations[0].day;
 ledger.import([b,a,b],()=>true);
 assert.equal(ledger.totals()[a.day],2);
 const separate=record(103,'different','different words','2026-12-14T00:00:56Z');
 separate.day=a.day;
 ledger.import([separate],()=>true);
 assert.equal(ledger.totals()[a.day],3);
 state.syncFromDay='2026-12-15';
 assert.equal(ledger.totals()[a.day],5);
});
test('recovering missing history preserves explicit zeroes and does not double ledger contributions',()=>{
 const ledger=new StatisticsLedger(StatisticsLedger.create({'2026-11-24':0}),measure);
 ledger.import([record(90,'one','one two','2026-11-25T00:00Z')],()=>true);
 ledger.restoreMissingDays({'2026-05-01':78,'2026-11-24':10,'2026-11-25':1});
 assert.equal(ledger.totals()['2026-05-01'],78);
 assert.equal(ledger.totals()['2026-11-24'],0);
 assert.equal(ledger.totals()['2026-11-25'],1);
 ledger.restoreMissingDays(ledger.totals());
 assert.equal(ledger.totals()['2026-11-25'],1);
});
test('late and out-of-order journal corrects desktop estimate without double counting, even with partial chains',()=>{
 const state=StatisticsLedger.create({'2026-11-20':42});const ledger=new StatisticsLedger(state,measure);
 ledger.observe('note.md','one',Date.parse('2026-11-23T00:00Z'),'baseline');
 ledger.observe('note.md','one two three',Date.parse('2026-11-26T00:00Z'),'file-mtime-estimate');
 const currentDay=new Date(Date.parse('2026-11-26T00:00Z'));const today=currentDay.getFullYear()+'-'+String(currentDay.getMonth()+1).padStart(2,'0')+'-'+String(currentDay.getDate()).padStart(2,'0');
 assert.equal(ledger.totals()[today],2);
 const a=record(1,'one','one two','2026-11-24T00:00Z'),b=record(2,'one two','one two three','2026-11-25T00:00Z');
 ledger.import([b],()=>true);assert.equal(ledger.totals()[today],1);assert.equal(ledger.totals()['2026-11-25'],1);
 ledger.import([a,b,b],()=>true);assert.equal(ledger.totals()[today],0);assert.equal(ledger.totals()['2026-11-24'],1);assert.equal(ledger.totals()['2026-11-25'],1);assert.equal(ledger.totals()['2026-11-20'],42);
 const reopened=new StatisticsLedger(JSON.parse(JSON.stringify(state)),measure);reopened.import([b,a],()=>true);assert.deepEqual(reopened.totals(),ledger.totals());
});
test('deletions, rewrites, baseline snapshots and excluded files do not inflate writing',()=>{
 const ledger=new StatisticsLedger(StatisticsLedger.create({}),measure);
 const a=record(3,'one','one two three','2026-11-24T00:00Z'),b=record(4,'one two three','one two','2026-11-24T00:01Z');
 ledger.import([a,b,{...a,id:uuid(5),kind:'baseline'}],()=>true);assert.equal(ledger.totals()['2026-11-24'],1);
 const excluded=record(6,'','many words here','2026-11-25T00:00Z');excluded.path='Templates/x.md';ledger.import([excluded],p=>!p.startsWith('Templates/'));assert.equal(ledger.totals()['2026-11-25'],undefined);
});
test('reader retries partial Resilio writes, ignores staging files, validates identity, timezone and safe paths',async()=>{
 const r=record(7,'one','two words','2026-11-25T14:00Z');const folder='_mobile-edit-history/v1/'+device,file=folder+'/'+r.id+'.json';let content='{',mtime=1;const errors=[];
 const adapter={exists:async()=>true,list:async p=>p.endsWith('/v1')?{files:[],folders:[folder]}:{files:[file,file+'.part'],folders:[]},stat:async()=>({mtime,size:content.length}),read:async()=>content};
 const reader=new MobileJournalReader(adapter,(p,e)=>errors.push(p));assert.equal((await reader.readAll()).length,0);assert.equal(errors.length,1);
 content=JSON.stringify(r);mtime++;assert.equal((await reader.readAll())[0].day,'2026-11-26');assert.equal((await reader.readAll()).length,1);
 assert.throws(()=>parseMobileRecord(JSON.stringify({...r,path:'../escape.md'})));
 assert.throws(()=>parseMobileRecord(JSON.stringify({...r,day:'2026-11-25'})));
 assert.throws(()=>parseMobileRecord(JSON.stringify({...r,path:'.obsidian/config.md'})));
});
