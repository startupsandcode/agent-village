import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptive, buildSite, priorFindings, revisedSite } from '../../office/lib/axiom-adaptive.mjs';
import { renderArtifact, artifactDigest } from '../../office/lib/static-site.mjs';
import { PLAN, QUINN, REVISION, SAM } from '../../office/lib/project-roles.mjs';

test('Sam’s JSON example builds a flat site with two working FAQ disclosures',()=>{
  const {system}=adaptive({system:SAM,input:'{}'});
  const example=JSON.parse(system.match(/\{"site":.*?\}/)[0]);
  const built=buildSite(example);
  assert.deepEqual(built.sections.map(section=>section.type),['hero','text','faq']);
  assert.equal(built.sections[0].actionText,built.sections[1].heading);
  const {html}=renderArtifact(built);
  assert.equal(html.match(/<details>/g).length,2);
  for(const [question,answer] of example.site[4].slice(2)){
    assert.ok(html.includes(`<summary>${question}</summary><p>${answer}</p>`));
  }
});

const site={title:'Studio',sections:[{type:'hero',heading:'Try & see',body:'Open',actionText:'Read'},{type:'text',heading:'Visit',body:'Weekdays'}]};
const empty={audience:'',expertise:'',rules:''};
function request(theme='forest',goal='Build a studio site'){
  const {html,css,sha256}=renderArtifact({...site,theme});
  return {system:QUINN,input:JSON.stringify({goal,html,css,sha256,domainProfile:empty}),format:'review'};
}
test('Maya preserves owner qualifiers and Quinn distinguishes external from blanket link bans',()=>{
  const goal='No external links';
  const planRequest=adaptive({system:PLAN,input:JSON.stringify({goal})});
  assert.match(planRequest.system,/"no external links" permits internal links/);
  assert.equal(JSON.parse(planRequest.input).goal,goal);
  for(const brief of [goal,'No links','No external links and use blue','Welcome guests']){
    const original=request('forest',brief);
    const data=JSON.parse(original.input);
    data.plan={acceptance:[brief==='Welcome guests' ? 'Welcome guests' : 'No links']};
    data.answer='Meet on Saturday';
    const sent=adaptive({...original,input:JSON.stringify(data)});
    const evidence=JSON.parse(sent.input);
    assert.equal(evidence.goal,brief);
    assert.equal(evidence.answer,data.answer);
    assert.deepEqual(evidence.plan,data.plan);
    if (brief.includes('links')) assert.equal(evidence.html,data.html);
    else assert.ok(Array.isArray(evidence.site));
    assert.match(sent.system,/goal and answer outrank conflicting plan or profile/);
    assert.match(sent.system,/href="#section-1" is internal.*"no external links".*"no links"/);
  }
});

test('re-review uses only the previous rejected receipt for this project and revision',()=>{
  const sha256='a'.repeat(64);
  const axiom={project:'p',revision:1,sha256,approved:false};
  const rejected={agent:'Quinn',type:'blocked',reviewedSha256:sha256,axiom,findings:['Price unconfirmed']};
  const project={id:'p',revisionCount:1,artifact:{previousSha256:sha256},events:[rejected]};
  assert.deepEqual(priorFindings(project),rejected.findings);
  for(const mismatch of [{project:'q'},{revision:2},{sha256:'b'.repeat(64)},{approved:true}]){
    const latest={...rejected,axiom:{...axiom,...mismatch}};
    assert.equal(priorFindings({...project,events:[rejected,latest]}),undefined);
  }
});

test('compact reviews reconstruct the exact files and retain format and role',()=>{
  for(const theme of ['forest','ocean','sunrise','slate']){
    const original=request(theme);
    const sent=adaptive(original),data=JSON.parse(sent.input);
    const restored=renderArtifact(buildSite({site:data.site}));
    assert.equal(restored.html,JSON.parse(original.input).html);
    assert.equal(restored.css,JSON.parse(original.input).css);
    assert.equal(data.html,undefined);
    assert.equal(data.site[0],theme);
    assert.equal(data.css,undefined);
    assert.equal(data.domainProfile,undefined);
    assert.equal(sent.format,'review');
    assert.match(sent.system,/Quinn/);
    assert.ok(sent.input.length<original.input.length);
  }
});
test('style-sensitive tasks and unknown styles keep the full evidence',()=>{
  const original=request('forest','Check contrast and responsive spacing');
  assert.equal(JSON.parse(adaptive(original).input).css,JSON.parse(original.input).css);
  const data=JSON.parse(request().input);
  data.css+='p{color:red}';
  assert.throws(()=>adaptive({...original,input:JSON.stringify(data)}),/receipt/);
  data.sha256=artifactDigest(data.html,data.css);
  assert.equal(JSON.parse(adaptive({...original,input:JSON.stringify(data)}).input).css,data.css);
});
test('correction preserves rejected content and escalates on CSS findings',()=>{
  const {html:currentHtml,css:currentCss}=JSON.parse(request().input);
  const edit=findings=>JSON.parse(adaptive({system:REVISION,input:JSON.stringify({currentHtml,currentCss,findings})}).input);
  assert.equal(edit(['Missing price']).currentHtml,currentHtml);
  assert.ok(edit(['Missing price']).standardStyle);
  assert.equal(edit(['CSS needs fixing']).currentCss,currentCss);
});
test('dimensions, type and grid details keep full style evidence',()=>{
  for(const goal of ['Make the title exactly 72px','Use a 20px border radius','Use square corners on the cards','Use a 3-column grid','Use serif headings']){
    const original=request('slate',goal);
    assert.equal(JSON.parse(adaptive(original).input).css,JSON.parse(original.input).css);
  }
});

test('local workflow defaults to Adaptive and holds a contradictory approval', async t=>{
  const { VillageEngine } = await import('../engine.mjs');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root=await mkdtemp(join(tmpdir(),'adaptive-local-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const results=[{question:'Where?'},{summary:'Local',audience:'Neighbors',acceptance:['Visit','Try'],decision:'Create site'},
    {site:['ocean','Studio',['h','Try & see','Open','Read'],['t','Visit','Weekdays']]},{approved:true,summary:'Approved',findings:['Visit info is missing']}];
  const calls=[];
  const engine=new VillageEngine({root,provider:{async generate(req){
    calls.push(JSON.parse(req.input));
    return {result:results.shift()};
  }}});
  const {id}=await engine.create('Studio site','request-test');
  await engine.answer(id,'Nearby','answer-test');
  await engine.build(id,'build-test');
  await engine.running.get(id)?.promise;
  const result=await engine.get(id);
  assert.equal(result.status,'changes_requested');
  assert.equal(calls.length,4);
  assert.equal(calls.at(-1).site[0],'ocean');
  assert.equal(result.events.at(-1).axiom.quinn,false);
  assert.equal(result.events.at(-1).axiom.checks,true);
});

test('noncanonical HTML keeps full bytes even when the CSS matches a known theme',()=>{
  const original=request();
  const data=JSON.parse(original.input);
  data.html=data.html.replace('<main>','<main class="changed">');
  data.sha256=artifactDigest(data.html,data.css);
  const sent=JSON.parse(adaptive({...original,input:JSON.stringify(data)}).input);
  assert.equal(sent.html,data.html);
  assert.equal(sent.css,data.css);
  assert.equal(sent.site,undefined);
});

test('interaction requires markup and language and color constraints retain both files',()=>{
  for (const goal of ['Hero button goes to Contact', 'A clickable CTA', 'Set lang to fr', 'Black and white','Green palette']){
    const original=request('forest',goal);
    const sent=JSON.parse(adaptive(original).input);
    assert.equal(sent.html,JSON.parse(original.input).html);
    if (/button|clickable/i.test(goal)) {
      assert.equal(sent.standardStyle.theme,'forest');
      assert.deepEqual(sent.standardStyle.palette,JSON.parse(original.input).css.match(/#[a-f0-9]{6}/g));
    } else assert.equal(sent.css,JSON.parse(original.input).css);
  }
  assert.match(adaptive(request()).system,/only scrolls to the next section/);
  assert.match(adaptive(request()).system,/text-only CTA/);
});

test('builder rejects conflicting compact and legacy site fields',()=>{
  assert.throws(()=>buildSite({title:'other',site:['ocean','Studio',['h','Try','Open','Read'],['t','Visit','Weekdays']]}),/Ambiguous/);
});

test('hero names its real destination without changing the model response',()=>{
  const input={site:['slate','Title',['h','Welcome','Story'],['t','Demo access','Details']]};
  assert.equal(buildSite(input).sections[0].actionText,'Demo access');
  assert.equal(input.site[2].length,3);
  input.site[3][1]='a'.repeat(61);
  assert.equal(buildSite(input).sections[0].actionText,'Read the next section');
  input.site.pop();
  assert.throws(()=>buildSite(input));
});

test('a bounded action correction reuses only an exact recognized artifact',()=>{
  const artifact=renderArtifact({...site,theme:'ocean'});
  const findings={findings:['Rename the hero button']};
  const result={actionText:'Visit'};
  const revised=revisedSite(result,artifact,findings);
  assert.equal(revised.sections[0].actionText,'Visit');
  assert.deepEqual(revised.sections[1],site.sections[1]);
  assert.throws(()=>revisedSite(result,{...artifact,css:artifact.css+' '},findings));
  assert.throws(()=>revisedSite(result,artifact,{findings:[]}));
  assert.throws(()=>revisedSite({...result,title:'Override'},artifact,findings));
  assert.throws(()=>revisedSite({actionText:'a'.repeat(61)},artifact,findings));
});

test('label patch cannot replace a design or unrelated heading correction',()=>{
  const artifact=renderArtifact({...site,theme:'ocean'});
  for(const finding of ['Increase hero button label contrast to meet WCAG','Rename the FAQ section to Questions']){
    const brief={findings:[finding]};
    const args={system:REVISION,input:JSON.stringify({...brief,currentHtml:artifact.html,currentCss:artifact.css})};
    const sent=JSON.parse(adaptive(args).input);
    assert.equal(sent.currentHtml,artifact.html);
    assert.throws(()=>revisedSite({actionText:'Read'},artifact,brief));
  }
});
