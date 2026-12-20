const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function setup() {
  let date = '2026-11-23';
  class TestDate extends Date {constructor(...args){super(...(args.length?args:[date+'T12:00:00+11:00']));}static now(){return new Date(date+'T12:00:00+11:00').getTime();}}
  const compiled = ts.transpileModule(fs.readFileSync('src/data/StatisticsDataManager.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, console, setTimeout, Date: TestDate,
    require: (name) => {
      if (name === 'dayjs') return { default: () => ({ format: () => date }) };
      if (name === './Settting') return { DailyStatisticsSettings: class {} };
      if (name === './mobile-journal' || name === './statistics-ledger') {
        const dependency = {}; const source = ts.transpileModule(fs.readFileSync('src/data/'+name.slice(2)+'.ts','utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
        vm.runInNewContext(source,{exports:dependency,console,Date:TestDate,Map,Set,require:n=>n==='diff'?require(n):({mobileTime:r=>r.modifiedAt})}); return dependency;
      }
      throw new Error(`Unexpected dependency: ${name}`);
    },
  });
  const manager = new exports.DailyStatisticsDataManager();
  const notes = new Map([['existing.md', 'one two'], ['Templates/base.md', 'ignored words']]);
  const backupFiles = new Map();
  manager.today = date;
  manager.loadingData = true;
  manager.plugin = {
    settings: { statisticsWord: true },
    shouldCountFile: (path) => !path.startsWith('Templates/'),
    isTemplateFile: (path) => path.startsWith('Templates/'),
    stripDailyTotalWordCountText: (text) => text.replace(/<todaystotalwordcount>/g, ''),
  };
  manager.app = { vault: {
    adapter: {
      exists: async(path)=>backupFiles.has(path),
      read: async(path)=>backupFiles.get(path),
      write: async(path,text)=>{backupFiles.set(path,text);},
      rename: async(from,to)=>{
        if (backupFiles.has(to)) throw new Error('Destination file already exists!');
        backupFiles.set(to,backupFiles.get(from));backupFiles.delete(from);
      },
    },
    getMarkdownFiles: () => [...notes.keys()].map((path) => ({ path })),
    read: async (file) => notes.get(file.path),
  } };
  let saves = 0;
  manager.saveStatisticsData = async () => { saves++; };
  return { manager, notes, backupFiles, setDate: (value) => { date = value; }, saves: () => saves };
}

test('only a whitespace-delimited ampersand adds a word', () => {
  const {manager} = setup();
  for (const [text, expected] of [
    ['&',1], ['A & B',3], ['& A &',3], ['A\t&\nB',3], ['& &',2],
    ['A&B',2], ['AT&T',2], ['A& B',2], ['A &B',2], ['&&',0], ['&amp;',1],
    ['plain text',2], ["don't re-enter 1,234.50",3], ['...',0], ['',0],
  ]) assert.equal(manager.getWordCount(text),expected,text);
  manager.plugin.settings.statisticsWord = false;
  assert.equal(manager.getWordCount('A & B'),5);
});

test('a standalone ampersand is credited once across editor, phone and recount', async () => {
  const {manager,notes} = setup();
  manager.plugin.loadData = async () => ({});
  notes.set('existing.md','A B');
  await manager.loadStatisticsData();
  await manager.recountVault();
  notes.set('existing.md','A & B');
  await manager.updateWordCount('A & B','existing.md');
  assert.equal(manager.currentWordCount,1);
  const ledger = manager.ledger();
  const edit = ledger.state.observations.at(-1);
  ledger.import([{kind:'edit',id:'copy',path:'existing.md',basis:'file-mtime',day:edit.day,
    modifiedAt:edit.time+1000,previousContent:'A B',content:'A & B'}],()=>true);
  await manager.recountVault();
  assert.equal(manager.currentWordCount,1);
  await manager.updateWordCount('A B','existing.md');
  assert.equal(manager.currentWordCount,0);
});

test('upgrading does not credit old ampersands or shift which words were written today', async () => {
  const {manager,notes} = setup();
  manager.plugin.loadData = async () => ({});
  const tokenize = manager.wordTokens.bind(manager);
  manager.wordTokens = text => tokenize(text).filter(token => token !== '&');
  notes.set('existing.md','A & B');
  await manager.loadStatisticsData();
  await manager.recountVault();
  notes.set('existing.md','A & B today');
  await manager.updateWordCount('A & B today','existing.md');
  const saved = JSON.parse(JSON.stringify(manager.data));
  delete saved.offlineLedger.ampersandsFromDay;
  manager.plugin.loadData = async () => saved;
  manager.wordTokens = tokenize;
  await manager.loadStatisticsData();
  await manager.recountVault();
  assert.equal(manager.currentWordCount,1);
  await manager.updateWordCount('A & B today more','existing.md');
  assert.equal(manager.currentWordCount,2);
  await manager.updateWordCount('A & B more','existing.md');
  assert.equal(manager.currentWordCount,1);
});

test('reimporting a pre-upgrade phone record does not increase historical totals', async () => {
  const {manager} = setup();
  manager.plugin.loadData = async () => ({});
  await manager.loadStatisticsData();
  const ledger = manager.ledger();
  const day = '2026-11-22';
  ledger.state.syncFromDay = day;
  ledger.state.mobile.old = {id:'old',day,path:'phone.md',before:0,after:2,delta:2};
  ledger.import([{kind:'edit',id:'old',path:'phone.md',basis:'file-mtime',day,
    modifiedAt:ledger.state.netFrom-86400000,previousContent:'',content:'A & B'}],()=>true);
  assert.equal(ledger.totals()[day],2);
});

test('word dates survive mixed edits, restart and midnight', async () => {
  const {manager,setDate} = setup();
  manager.plugin.loadData = async () => ({});
  await manager.loadStatisticsData();
  await manager.recountVault();
  const edit = text => manager.updateWordCount(text, 'existing.md');
  await edit('one fresh two new');
  assert.equal(manager.currentWordCount,2);
  await edit('one fresh tw new');
  assert.equal(manager.currentWordCount,2);
  await edit('fresh tw new');
  assert.equal(manager.currentWordCount,2);
  const saved = JSON.stringify(manager.data);
  assert.ok(!saved.includes('fresh'));
  manager.plugin.loadData = async () => JSON.parse(saved);
  await manager.loadStatisticsData();
  await edit('fresh new');
  assert.equal(manager.currentWordCount,2);
  await edit('fresh');
  assert.equal(manager.currentWordCount,1);
  setDate('2026-11-24');
  await edit('today fresh');
  await edit('today');
  assert.equal(manager.currentWordCount,1);
  assert.equal(manager.data.dayCounts['2026-11-23'],1);
  await edit('');
  assert.equal(manager.currentWordCount,0);
});

test('a rendered template is free even when the first save includes writing', async () => {
  const {manager,notes} = setup();
  notes.set('Templates/base.md','---\ntags: sample\n---\n# Meeting {{date}}\n## Agenda');
  manager.plugin.loadData = async () => ({});
  await manager.loadStatisticsData();
  await manager.recountVault();
  const header = '# Meeting 2026-11-23\n## Agenda';
  notes.set('first.md',header);
  await manager.recountVault();
  assert.equal(manager.currentWordCount,0);
  notes.set('second.md',header+'\nnew words');
  await manager.recountVault();
  assert.equal(manager.currentWordCount,2);
  await manager.updateWordCount('new words','second.md');
  assert.equal(manager.currentWordCount,2);
  await manager.updateWordCount('plain text','plain.md');
  assert.equal(manager.currentWordCount,4);
});

test('staged daily headers, live counters and phone copies do not earn words', async () => {
  const {manager} = setup();
  manager.plugin.loadData = async () => ({});
  await manager.loadStatisticsData();
  await manager.recountVault();
  const header = '23-11-2026\n\n#thino/multi\n\n- [ ] first task\n- [ ] second task\n\n---\n\n'+
    'Original post:\n\nExample.md\n\n---\n\n';
  const template = header+'Total number of words in this note: 42\n\n---\n\n<todaystotalwordcount>\n\n---\n';
  const edit = text => manager.updateWordCount(text,'daily.md');
  await edit(header+'<wordcount>\n\n---\n\n---');
  assert.equal(manager.currentWordCount,0);
  await edit(template);
  assert.equal(manager.currentWordCount,0);
  await edit(template.replace('42','43')+'hello');
  assert.equal(manager.currentWordCount,1);
  await edit(template.replace('42','44')+'hello world');
  assert.equal(manager.currentWordCount,2);
  const ledger = manager.ledger();
  const last = ledger.state.observations.at(-1);
  ledger.import([{kind:'edit',id:'copy',path:'daily.md',basis:'file-mtime',day:last.day,
    modifiedAt:last.time+10000,previousContent:'',
    content:(template.replace('42','44')+'hello world').replace(/\n/g,'\r\n')}],()=>true);
  assert.equal(ledger.totals()[last.day],2);
});

test('one mobile save of 72 desktop words only counts once despite a refreshed note counter', async () => {
  const {manager} = setup();
  manager.plugin.loadData = async () => ({});
  await manager.loadStatisticsData();
  const ledger = manager.ledger(), state = ledger.state;
  const path = 'draft.md', start = state.netFrom;
  const draft = (counter, words) => 'Total number of words in this note: '+counter+'\n\nbase'+' word'.repeat(words);
  ledger.observe(path,draft(10,0),start,'baseline');
  ledger.observe(path,draft(11,1),start+1000,'desktop-observed');
  ledger.observe(path,draft(11,72),start+94000,'desktop-observed');
  const day = state.observations.at(-1).day;
  const sync = {kind:'edit',id:'phone',basis:'file-mtime',path,day,modifiedAt:start+97000,
    previousContent:draft(10,0),content:draft(82,72).replace(/\n/g,'\r\n')};
  ledger.import([sync],()=>true);
  assert.equal(ledger.totals()[day],72);
  // Reproduce a 1.2.8 installation which already counted both copies.
  delete state.counterHashes;
  delete state.counterSyncFromDay;
  assert.equal(ledger.totals()[day],144);
  const saved = JSON.parse(JSON.stringify(manager.data));
  manager.plugin.loadData = async () => saved;
  await manager.loadStatisticsData();
  const upgraded = manager.ledger();
  upgraded.import([sync],()=>true);
  upgraded.observe(path,draft(11,72),start+99000,'desktop-observed');
  assert.equal(upgraded.totals()[day],72);
  upgraded.observe(path,draft(83,73),start+101000,'desktop-observed');
  upgraded.import([sync],()=>true);
  assert.equal(upgraded.totals()[day],73);
  const restarted = JSON.parse(JSON.stringify(manager.data));
  manager.plugin.loadData = async () => restarted;
  await manager.loadStatisticsData();
  assert.equal(manager.ledger().totals()[day],73);
});

test('equal-sized edits with different prose are not counter refreshes', async () => {
  const {manager} = setup();
  manager.plugin.loadData = async () => ({});
  await manager.loadStatisticsData();
  const ledger = manager.ledger(), start = ledger.state.netFrom;
  const path = 'draft.md', base = 'Total number of words in this note: 3\n\nbase';
  ledger.observe(path,base,start,'baseline');
  ledger.observe(path,base+' two words',start+1000,'desktop-observed');
  const day = ledger.state.observations[0].day;
  ledger.import([{kind:'edit',id:'phone',basis:'file-mtime',path,day,modifiedAt:start+12000,
    previousContent:base,content:base.replace('3','5')+' other words'}],()=>true);
  assert.equal(ledger.totals()[day],4);
});

test('a counter refresh during upgrade does not strand template credits', async () => {
  const {manager,notes} = setup();
  manager.plugin.loadData = async () => ({});
  notes.set('Templates/base.md','Generated {{date}}');
  await manager.loadStatisticsData();
  const ledger = manager.ledger();
  const start = ledger.state.netFrom;
  ledger.observe('new.md','Generated 2026-11-23',start,'file-mtime-estimate',0);
  ledger.observe('new.md','Generated 2026-11-23 my words',start,'desktop-observed');
  for (const t of ledger.state.observations) delete t.delta;
  const saved = JSON.parse(JSON.stringify(manager.data));
  delete saved.offlineLedger.snapshots['new.md'].words;
  manager.plugin.loadData = async () => saved;
  await manager.loadStatisticsData();
  await manager.updateWordCount('Generated 2026-11-24 my words','new.md');
  assert.equal(manager.currentWordCount,2);
  await manager.updateWordCount('Generated 2026-11-24 my','new.md');
  assert.equal(manager.currentWordCount,1);
});

test('loading an existing empty ledger preserves all legacy calendar history', async () => {
  const {manager} = setup();
  const history = {'2026-05-01': 78, '2026-11-22': 42};
  manager.plugin.loadData = async () => ({dayCounts: history,
    offlineLedger: {schema:1,base:{},manual:{},snapshots:{},observations:[],mobile:{}}});
  await manager.loadStatisticsData();
  assert.equal(manager.data.dayCounts['2026-05-01'], 78);
  assert.equal(manager.data.dayCounts['2026-11-22'], 42);
  manager.updateCounts(false);
  assert.equal(manager.data.offlineLedger.base['2026-05-01'], 78);
});

test('independent backup recovers dates after data.json is reset without doubling current totals', async () => {
  const {manager, backupFiles} = setup();
  manager.data.dayCounts = {'2026-05-01':78,'2026-11-22':42};
  manager.plugin.loadData = async () => ({});
  manager.plugin.saveData = async () => {};
  await Object.getPrototypeOf(manager).saveStatisticsData.call(manager);
  const backup = '.obsidian/plugins/daily-statistics/statistics-history.json';
  assert.equal(JSON.parse(backupFiles.get(backup))['2026-05-01'],78);
  manager.plugin.loadData = async () => ({dayCounts:{'2026-11-23':9},
    offlineLedger:{schema:1,base:{'2026-11-23':9},manual:{},snapshots:{},observations:[],mobile:{}}});
  await manager.loadStatisticsData();
  assert.equal(manager.data.dayCounts['2026-05-01'],78);
  assert.equal(manager.data.dayCounts['2026-11-22'],42);
  assert.equal(manager.data.dayCounts['2026-11-23'],9);
});

test('failed independent backup prevents overwriting the primary statistics file', async () => {
  const {manager} = setup();
  let saved = false;
  manager.data.dayCounts = {'2026-05-01':78};
  manager.plugin.loadData = async () => ({});
  manager.plugin.saveData = async () => {saved = true;};
  manager.app.vault.adapter.write = async () => {throw new Error('disk unavailable');};
  await Object.getPrototypeOf(manager).saveStatisticsData.call(manager);
  assert.equal(saved,false);
});

test('goal backup restores missing targets and preserves intentional zero or changed goals', async () => {
  const {manager, backupFiles} = setup();
  manager.data.weeklyPlan = {'2026_33':350,'2026_40':420,'2026_41':350};
  manager.plugin.loadData = async () => ({});
  manager.plugin.saveData = async () => {};
  await Object.getPrototypeOf(manager).saveStatisticsData.call(manager);
  const backup = '.obsidian/plugins/daily-statistics/statistics-goals.json';
  assert.equal(JSON.parse(backupFiles.get(backup))['2026_33'],350);
  manager.plugin.loadData = async () => ({weeklyPlan:{'2026_40':0,'2026_41':700}});
  await manager.loadStatisticsData();
  assert.equal(manager.data.weeklyPlan['2026_33'],350);
  assert.equal(manager.data.weeklyPlan['2026_40'],0);
  assert.equal(manager.data.weeklyPlan['2026_41'],700);
});

test('repeated saves update existing backups and primary data through the Obsidian adapter', async () => {
  const {manager, backupFiles} = setup();
  const saved = [];
  manager.plugin.loadData = async () => ({});
  manager.plugin.saveData = async data => {saved.push(JSON.parse(JSON.stringify(data)));};
  manager.data.weeklyPlan = {'2026_33':350};
  const save = () => Object.getPrototypeOf(manager).saveStatisticsData.call(manager);
  await save();
  await manager.updateWordCount('one two', 'existing.md');
  await manager.updateWordCount('one two three', 'existing.md');
  await save();
  manager.data.weeklyPlan['2026_33'] = 420;
  await manager.updateWordCount('one two three four', 'existing.md');
  await save();
  assert.equal(saved.at(-1).dayCounts['2026-11-23'],2);
  assert.equal(JSON.parse(backupFiles.get('.obsidian/plugins/daily-statistics/statistics-history.json'))['2026-11-23'],2);
  assert.equal(JSON.parse(backupFiles.get('.obsidian/plugins/daily-statistics/statistics-goals.json'))['2026_33'],420);
});

test('a partially written backup is recovered from its staged complete copy', async () => {
  const {manager, backupFiles} = setup();
  const path = '.obsidian/plugins/daily-statistics/statistics-history.json';
  backupFiles.set(path, '{');
  backupFiles.set(path+'.tmp', JSON.stringify({'2026-05-01':78}));
  manager.plugin.loadData = async () => ({});
  await manager.loadStatisticsData();
  assert.equal(manager.data.dayCounts['2026-05-01'],78);
});

test('textcopy markers do not contribute words, characters, or sync transitions', async () => {
  const {manager} = setup();
  const marker = '<!-- textcopy:b38ae05ceb29545ca647e01546d7c9a0d10a9b16a1bdae3740f861ab69bc479b -->';
  assert.equal(manager.getWordCount(manager.stripIgnoredNoteText(marker)),0);
  assert.equal(manager.getWordCount(manager.stripIgnoredNoteText('hello '+marker+' world')),2);
  manager.plugin.settings.statisticsWord = false;
  assert.equal(manager.getWordCount(manager.stripIgnoredNoteText('\\'+marker)),0);
  assert.equal(manager.getWordCount(manager.stripIgnoredNoteText('hello'+marker)),5);
  manager.plugin.settings.statisticsWord = true;
  manager.data.offlineLedger = {schema:1,base:{},manual:{},snapshots:{},observations:[],mobile:{}};
  const ledger = manager.ledger();
  ledger.observe('note.md','hello world',Date.now(),'baseline');
  ledger.observe('note.md','hello'+marker+' world',Date.now(),'desktop-observed');
  assert.equal(manager.data.offlineLedger.observations.length,0);
  ledger.observe('note.md','hello world again',Date.now(),'desktop-observed');
  assert.equal(manager.data.offlineLedger.observations[0].after-manager.data.offlineLedger.observations[0].before,1);
});

test('activity reports are excluded without dropping surrounding prose or unrelated tables', async () => {
  const {manager} = setup();
  const report = [
    '| Note   | Edited Words | Last Modified Time | Focused |',
    '| ------ | ------------ | ------------------ | ------- |',
    '| [[Example\\|Example]] | 869 | 2026-12-13 22:15 | 41 min |',
    '| [[Another]] | 263 | 2026-12-12 19:48 | 1 h 12 min |',
  ].join('\r\n');
  const other = report.replace('Focused', 'Notes');
  assert.equal(manager.stripActivityTables(other), other);
  const text = '---\r\ntitle: skip this\r\n---\r\nbefore\r\n'+report+'\r\nafter';
  manager.plugin.loadData = async () => ({});
  await manager.loadStatisticsData();
  const ledger = manager.ledger();
  const now = Date.now();
  ledger.observe('daily.md',text,now,'desktop-observed',0);
  assert.equal(ledger.state.snapshots['daily.md'].count,2);
  ledger.observe('daily.md',text.replace('869','927'),now+1000,'desktop-observed');
  assert.equal(ledger.state.observations.length,1);
  ledger.observe('daily.md',text+' more',now+2000,'desktop-observed');
  assert.equal(ledger.state.snapshots['daily.md'].count,3);
});

test('upgrading removes a previously counted report from today without changing previous days', async () => {
  const {manager} = setup();
  manager.plugin.loadData = async () => ({});
  await manager.loadStatisticsData();
  const report = '| Note | Edited Words | Last Modified Time | Focused |\n| --- | --- | --- | --- |\n| [[Note]] | 15 | 2026-11-22 09:00 | 3 min |';
  const strip = manager.stripActivityTables;
  manager.stripActivityTables = text => text;
  const ledger = manager.ledger();
  const now = Date.now();
  ledger.state.syncFromDay = new Date(now).toLocaleDateString('sv-SE');
  ledger.observe('daily.md',report,now-86400000,'file-mtime-estimate',0);
  ledger.observe('daily.md','',now+1000,'desktop-observed');
  ledger.observe('daily.md',report,now+2000,'file-mtime-estimate');
  const [past,,today] = ledger.state.observations;
  const old = ledger.totals();
  assert.ok(old[today.day] > 0);
  manager.stripActivityTables = strip;
  ledger.observe('daily.md',report,now+3000,'file-mtime-estimate');
  assert.equal(ledger.totals()[past.day],old[past.day]);
  assert.equal(ledger.totals()[today.day],0);
  assert.equal(ledger.state.observations.length,3);
});

test('baseline, external edits and imports, exclusions, and repeated scans', async () => {
  const { manager, notes, saves } = setup();
  manager.data.dayCounts['2026-11-22'] = 120;
  await manager.recountVault();
  assert.equal(manager.currentWordCount, 0);
  assert.equal(manager.data.todayWordCount['Templates/base.md'], undefined);
  notes.set('existing.md', 'one two three');
  notes.set('mobile.md', '---\ntitle: ignored metadata\n---\nfour five <todaystotalwordcount>');
  await manager.recountVault();
  assert.equal(manager.currentWordCount, 3);
  await manager.recountVault();
  assert.equal(manager.currentWordCount, 3);
  assert.equal(manager.data.dayCounts['2026-11-22'], 120);
  assert.equal(saves(), 3);
});

test('preserves tracked progress and manual adjustment on initial baseline', async () => {
  const { manager, notes } = setup();
  manager.data.todayWordCount['existing.md'] = { initial: 1, current: 2 };
  manager.data.currentManuallyModifyWordCount = 9;
  notes.set('existing.md', 'one two three');
  await manager.recountVault();
  assert.equal(manager.currentWordCount, 11);
});

test('midnight establishes a fresh baseline and preserves the previous day', async () => {
  const { manager, notes, setDate } = setup();
  await manager.recountVault();
  notes.set('existing.md', 'one two three');
  await manager.recountVault();
  setDate('2026-11-24');
  await manager.recountVault();
  assert.equal(manager.currentWordCount, 0);
  assert.equal(manager.data.dayCounts['2026-11-23'], 1);
  notes.set('existing.md', 'one two three four');
  await manager.recountVault();
  assert.equal(manager.currentWordCount, 1);
});

test('a concurrent editor update is not overwritten by the scan', async () => {
  const { manager } = setup();
  await manager.recountVault();
  manager.app.vault.read = async () => {
    manager.data.todayWordCount['existing.md'].current = 4;
    return 'one two three';
  };
  await manager.recountVault();
  assert.equal(manager.currentWordCount, 2);
});

test('cancelled scans do not save or replace the baseline', async () => {
  const { manager, saves } = setup();
  await manager.recountVault(() => true);
  assert.equal(saves(), 0);
  assert.equal(manager.data.vaultRecountDate, '');
});

test('the first mobile sync after midnight counts toward today only', async () => {
  const { manager, notes, setDate } = setup();
  await manager.recountVault();
  notes.set('existing.md', 'one two three');
  await manager.recountVault();
  setDate('2026-11-24');
  notes.set('existing.md', 'one two three four five');
  notes.set('mobile.md', 'new mobile note');
  await manager.recountVault();
  assert.equal(manager.data.dayCounts['2026-11-23'], 1);
  assert.equal(manager.data.dayCounts['2026-11-24'], 5);
  await manager.recountVault();
  assert.equal(manager.currentWordCount, 5);
});

test('saving after midnight rolls the baseline before the next recount', async () => {
  const { manager, notes, setDate } = setup();
  await manager.recountVault();
  notes.set('existing.md', 'one two three');
  await manager.recountVault();
  manager.data.currentManuallyModifyWordCount = 7;
  manager.updateCounts(false);
  manager.plugin.loadData = async () => ({});
  manager.plugin.saveData = async () => {};
  setDate('2026-11-24');
  await Object.getPrototypeOf(manager).saveStatisticsData.call(manager);
  assert.equal(manager.data.dayCounts['2026-11-23'], 8);
  assert.equal(manager.data.dayCounts['2026-11-24'], 0);
  notes.set('existing.md', 'one two three four');
  await manager.recountVault();
  assert.equal(manager.data.dayCounts['2026-11-24'], 1);
});

test('an editor note read crossing midnight is attributed to the new day', async () => {
  const { manager, setDate } = setup();
  await manager.recountVault();
  manager.app.vault.getFileByPath = (path) => ({ path });
  manager.app.vault.read = async () => {
    setDate('2026-11-24');
    return 'one two three';
  };
  await manager.updateWordCount(null, 'existing.md');
  assert.equal(manager.data.dayCounts['2026-11-23'], 0);
  assert.equal(manager.data.dayCounts['2026-11-24'], 1);
});

test('reloading yesterday\'s persisted baselines assigns synced growth to today', async () => {
  const { manager, notes, setDate } = setup();
  await manager.recountVault();
  notes.set('existing.md', 'one two three');
  await manager.recountVault();
  const persisted = JSON.parse(JSON.stringify(manager.data));
  setDate('2026-11-24');
  manager.plugin.loadData = async () => persisted;
  await manager.loadStatisticsData();
  notes.set('existing.md', 'one two three four');
  await manager.recountVault();
  assert.equal(manager.data.dayCounts['2026-11-23'], 1);
  assert.equal(manager.data.dayCounts['2026-11-24'], 1);
});
