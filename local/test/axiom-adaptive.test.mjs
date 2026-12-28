import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptive } from '../../office/lib/axiom-adaptive.mjs';
import { renderArtifact, artifactDigest } from '../../office/lib/static-site.mjs';
import { QUINN, REVISION } from '../../office/lib/project-roles.mjs';

const site={title:'Studio',sections:[{type:'hero',heading:'Try & see',body:'Open',actionText:'Read'},{type:'text',heading:'Visit',body:'Weekdays'}]};
const empty={audience:'',expertise:'',rules:''};
function request(theme='forest',goal='Build a studio site'){
  const {html,css,sha256}=renderArtifact({...site,theme});
  return {system:QUINN,input:JSON.stringify({goal,html,css,sha256,domainProfile:empty}),format:'review'};
}
test('known CSS gets a concise dictionary entry while HTML, format and actual role stay bound',()=>{
  for(const theme of ['forest','ocean','sunrise','slate']){
    const original=request(theme);
    const sent=adaptive(original),data=JSON.parse(sent.input);
    assert.equal(data.html,JSON.parse(original.input).html);
    assert.equal(data.standardStyle.theme,theme);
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
    {...site,theme:'ocean'},{approved:true,summary:'Approved',findings:['Visit info is missing']}];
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
  assert.equal(calls.at(-1).standardStyle.theme,'ocean');
  assert.equal(result.events.at(-1).axiom.quinn,false);
  assert.equal(result.events.at(-1).axiom.checks,true);
});
