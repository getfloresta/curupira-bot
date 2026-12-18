import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,createHmac} from 'node:crypto';
import {once} from 'node:events';
import {evaluateAuthorization,REPORT_MARKER} from '../src/policy.js';
import {authorizationRequested,githubClient} from '../src/bot.js';
import {makeServer} from '../src/server.js';

const repository='test/repo';
const conn=nodes=>({nodes,pageInfo:{hasNextPage:false}});
const issue=(overrides={})=>({number:123,state:'OPEN',repository:{nameWithOwner:repository},assignees:conn([{login:'alice'}]),...overrides});
const pr=(nodes=[],overrides={})=>({state:'OPEN',author:{login:'Alice'},closingIssuesReferences:conn(nodes),...overrides});
const payload={action:'opened',installation:{id:1},repository:{id:2,owner:{login:'test'},name:'repo'},pull_request:{number:4}};
const codes=result=>result.reasons.map(r=>r.code);
const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});

test('authorization requires a linked issue',()=>assert.deepEqual(codes(evaluateAuthorization(pr(),repository)),['NO_LINKED_ISSUE']));
test('an open issue assigned to the author is authorized, case insensitive',()=>assert.equal(evaluateAuthorization(pr([issue()]),repository).status,'authorized'));
test('unassigned issue is unauthorized',()=>assert.deepEqual(codes(evaluateAuthorization(pr([issue({assignees:conn([])})]),repository)),['ISSUE_UNASSIGNED']));
test('issue assigned to another user is unauthorized',()=>assert.deepEqual(codes(evaluateAuthorization(pr([issue({assignees:conn([{login:'bob'}])})]),repository)),['AUTHOR_NOT_ASSIGNED']));
test('closed issue is unauthorized',()=>assert.deepEqual(codes(evaluateAuthorization(pr([issue({state:'CLOSED'})]),repository)),['ISSUE_NOT_OPEN']));
test('cross-repository issue is unauthorized',()=>assert.deepEqual(codes(evaluateAuthorization(pr([issue({repository:{nameWithOwner:'other/repo'}})]),repository)),['CROSS_REPOSITORY_ISSUE']));
test('all linked issues must pass; multiple assignees are allowed',()=>{
  const shared=issue({assignees:conn([{login:'bob'},{login:'alice'}])});
  assert.equal(evaluateAuthorization(pr([shared]),repository).status,'authorized');
  assert.equal(evaluateAuthorization(pr([shared,issue({number:124,assignees:conn([])})]),repository).status,'unauthorized');
});
test('closed or merged PR is skipped',()=>{for(const state of ['CLOSED','MERGED']) assert.equal(evaluateAuthorization(pr([],{state}),repository).status,'skipped');});
test('truncated link or assignee data is an error, not a policy violation',()=>{
  assert.throws(()=>evaluateAuthorization(pr([],{closingIssuesReferences:{nodes:[],pageInfo:{hasNextPage:true}}}),repository));
  assert.throws(()=>evaluateAuthorization(pr([issue({assignees:{nodes:[],pageInfo:{hasNextPage:true}}})]),repository));
});
test('only relevant PR events schedule audits',()=>{
  for(const action of ['opened','reopened','edited','ready_for_review','synchronize']) assert.equal(authorizationRequested('pull_request',{action}),true);
  for(const action of ['closed','labeled']) assert.equal(authorizationRequested('pull_request',{action}),false);
  assert.equal(authorizationRequested('issue_comment',payload),false);
});
function mockGitHub(initial,initialComments=[]) {
  let current=initial;
  let comments=[...initialComments];
  const calls=[];
  const setPR=value=>{current=value};
  const getComments=()=>comments;
  const reply=githubClient({appId:123,privateKey,fetchImpl:async(url,options)=>{
    const path=new URL(url).pathname;
    const method=options.method;
    const body=options.body ? JSON.parse(options.body) : undefined;
    calls.push({path,method,body});
    let value;
    if(path==='/app/installations/1/access_tokens') value={token:'mock'};
    else if(path==='/repos/test/repo/contents/.github/curupira-bot.yml') return new Response('',{status:404});
    else if(path==='/graphql') value=current?.errors ? current : {data:{repository:{nameWithOwner:repository,pullRequest:current}}};
    else if(path==='/repos/test/repo/issues/4/comments' && method==='GET') value=comments;
    else if(path==='/repos/test/repo/issues/4/comments' && method==='POST') {value={id:99,body:body.body,performed_via_github_app:{id:123}};comments.push(value)}
    else if(path==='/repos/test/repo/issues/comments/99' && method==='PATCH') {value={id:99,body:body.body,performed_via_github_app:{id:123}};comments=comments.map(c=>c.id===99?value:c);}
    else throw new Error('Unexpected API: '+method+' '+path);
    return new Response(JSON.stringify(value),{status:200});
  }});
  return {reply,calls,setPR,getComments};
}
test('unauthorized PR generates one dry-run report; never changes PR state',async()=>{
  const gh=mockGitHub(pr());
  assert.equal(await gh.reply(payload),'unauthorized');
  assert.match(gh.getComments()[0].body,/Unauthorized \(dry run\)/);
  assert.match(gh.getComments()[0].body,/has not been closed or blocked/);
  assert.equal(await gh.reply({...payload,action:'edited'}),'unauthorized (unchanged)');
  assert.equal(gh.getComments().length,1);
  assert.ok(gh.calls.every(c=>!c.path.includes('/pulls/')));
  gh.setPR(pr([issue()]));
  await gh.reply({...payload,action:'edited'});
  assert.match(gh.getComments()[0].body,/Authorized \(dry run\)/);
  assert.equal(gh.getComments().length,1);
});
test('authorized PR receives one report that follows authorization changes',async()=>{
  const gh=mockGitHub(pr([issue()]));
  assert.equal(await gh.reply(payload),'authorized');
  assert.match(gh.getComments()[0].body,/Authorized \(dry run\)/);
  assert.equal(await gh.reply(payload),'authorized (unchanged)');
  assert.equal(gh.getComments().length,1);
  gh.setPR(pr([]));
  await gh.reply(payload);
  assert.match(gh.getComments()[0].body,/Unauthorized \(dry run\)/);
  gh.setPR(pr([issue()]));
  await gh.reply(payload);
  assert.match(gh.getComments()[0].body,/Authorized \(dry run\)/);
  assert.equal(gh.getComments().length,1);
});
test('a contributor cannot impersonate the bot comment marker',async()=>{
  const gh=mockGitHub(pr(),[{id:42,body:REPORT_MARKER+'\nfake'}]);
  await gh.reply(payload);
  assert.equal(gh.getComments().length,2);
  assert.equal(gh.getComments()[0].body,REPORT_MARKER+'\nfake');
});
test('API failure does not generate an unauthorized report',async()=>{
  const gh=mockGitHub({errors:[{message:'Forbidden'}]});
  await assert.rejects(gh.reply(payload),/could not resolve/);
  assert.equal(gh.getComments().length,0);
});
test('concurrent PR events produce a single report',async()=>{
  const gh=mockGitHub(pr());
  await Promise.all([gh.reply(payload),gh.reply({...payload,action:'edited'})]);
  assert.equal(gh.getComments().length,1);
});
test('signed pull_request webhooks reach the audit handler',async t=>{
  const gh=mockGitHub(pr());
  let processed;
  const completed=new Promise(resolve=>{processed=resolve;});
  const server=makeServer({secret:'secret',allowlist:new Set(['2']),reply:async p=>{await gh.reply(p);processed();},logger:{info(){},error(){}}});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  const body=JSON.stringify(payload);
  const sign='sha256='+createHmac('sha256','secret').update(body).digest('hex');
  const res=await fetch('http://127.0.0.1:'+server.address().port+'/webhook',{method:'POST',body,headers:{'x-hub-signature-256':sign,'x-github-delivery':'pr-1','x-github-event':'pull_request'}});
  assert.equal(res.status,202);
  await completed;
  assert.equal(gh.getComments().length,1);
});
