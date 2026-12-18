import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,createHmac} from 'node:crypto';
import {once} from 'node:events';
import {githubClient,issueRevalidationRequested} from '../src/bot.js';
import {evaluateAuthorization} from '../src/policy.js';
import {parsePolicy} from '../src/config.js';
import {makeServer} from '../src/server.js';

const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const repo='base/project';
const connection=nodes=>({nodes,pageInfo:{hasNextPage:false,endCursor:null}});
const issue=(login='alice',state='OPEN')=>({number:10,state,repository:{nameWithOwner:repo},assignees:connection(login?[{login}]:[])});
const pr=(issues=[],author='alice')=>({state:'OPEN',author:{login:author},closingIssuesReferences:connection(issues)});
const base={installation:{id:1},repository:{id:2,owner:{login:'base'},name:'project'}};
const pullPayload={...base,action:'opened',pull_request:{number:20,head:{repo:{full_name:'alice/project',fork:true}},base:{repo:{full_name:repo}},user:{login:'alice'}}};
const issuePayload={...base,action:'unassigned',issue:{number:10}};
const policy=(mode,bypass=false)=>'authorization:\n  mode: '+mode+'\n  allow-maintainer-bypass: '+bypass+'\n';
const configBody=source=>({type:'file',encoding:'base64',size:Buffer.byteLength(source),content:Buffer.from(source).toString('base64')});

function mock({source=policy('dry-run'),current=pr(),permission={permission:'read',role_name:'read'},links=connection([{number:20,state:'OPEN',repository:{nameWithOwner:repo}}]),failClose=false,afterComment,configStatus=200}={}) {
  const calls=[],comments=[];
  let nextId=100, active=structuredClone(current),config=source,related=links;
  const reply=githubClient({appId:123,privateKey,fetchImpl:async(url,options)=>{
    const u=new URL(url),path=u.pathname,method=options.method;
    const body=options.body?JSON.parse(options.body):undefined;
    calls.push({path,method,body,search:u.search});
    let value;
    if(path==='/app/installations/1/access_tokens') value={token:'mock'};
    else if(path==='/repos/base/project/contents/.github/curupira-bot.yml') {
      if(configStatus!==200) return new Response('',{status:configStatus});
      value=configBody(config);
    } else if(path.startsWith('/repos/base/project/collaborators/')) value=permission;
    else if(path==='/graphql') {
      if(body.query.includes('CurupiraIssuePRs')) {
        const pages=Array.isArray(related)?related:[related];
        const page=body.variables.after?1:0;
        value={data:{repository:{issue:{closedByPullRequestsReferences:pages[page]}}}};
      } else value={data:{repository:{nameWithOwner:repo,pullRequest:active}}};
    } else if(path==='/repos/base/project/issues/20/comments' && method==='GET') value=comments;
    else if(path==='/repos/base/project/issues/20/comments' && method==='POST') {
      value={id:nextId++,body:body.body,performed_via_github_app:{id:123}};
      comments.push(value);
      if(afterComment) afterComment({setPolicy:s=>{config=s},setPR:p=>{active=p}});
    } else if(path.startsWith('/repos/base/project/issues/comments/') && method==='PATCH') {
      const id=Number(path.split('/').pop()),comment=comments.find(c=>c.id===id);
      assert.ok(comment);
      Object.assign(comment,{body:body.body});
      value=comment;
    } else if(path==='/repos/base/project/pulls/20' && method==='PATCH') {
      if(failClose) return new Response('',{status:403});
      active.state='CLOSED';
      value={state:'closed',merged:false};
    } else throw new Error('Unexpected API '+method+' '+path);
    return new Response(JSON.stringify(value),{status:200});
  }});
  return {reply,calls,comments,setPR:p=>{active=p},setPolicy:s=>{config=s},isClosed:()=>active.state==='CLOSED',closeCalls:()=>calls.filter(c=>c.path.includes('/pulls/')&&c.method==='PATCH')};
}

test('disabled policy does not even query PR links or post comments',async()=>{
  const gh=mock({source:policy('disabled')});
  assert.equal(await gh.reply(pullPayload),'skipped');
  assert.equal(gh.calls.length,2);
});
test('enforce is explicit, reads only the default branch, comments before close and confirms closure',async()=>{
  const gh=mock({source:policy('enforce')});
  assert.equal(await gh.reply(pullPayload),'unauthorized (closed)');
  assert.equal(gh.isClosed(),true);
  assert.equal(gh.closeCalls().length,1);
  assert.deepEqual(gh.closeCalls()[0].body,{state:'closed'});
  assert.equal(gh.comments.length,1);
  assert.match(gh.comments[0].body,/was closed by curupira-bot/);
  const close=gh.calls.findIndex(c=>c.path.includes('/pulls/'));
  const comment=gh.calls.findIndex(c=>c.method==='POST'&&c.path.endsWith('/comments'));
  assert.ok(close>comment);
  assert.equal(gh.calls.filter(c=>c.path.includes('/contents/')).length,2);
  assert.ok(gh.calls.filter(c=>c.path.includes('/contents/')).every(c=>c.search===''));
});
test('missing policy defaults to dry-run; invalid or inaccessible configuration cannot close PR',async()=>{
  const missing=mock({configStatus:404});
  await missing.reply(pullPayload);
  assert.equal(missing.closeCalls().length,0);
  assert.match(missing.comments[0].body,/dry run/);
  for(const gh of [mock({source:'authorization:\n  mode: enforce\n  unknown: true'}),mock({configStatus:403})]){
    await assert.rejects(gh.reply(pullPayload));
    assert.equal(gh.closeCalls().length,0); assert.equal(gh.comments.length,0);
  }
});
test('enforce confirms latest assignment and policy before closure',async()=>{
  for(const afterComment of [({setPR})=>setPR(pr([issue()])),({setPolicy})=>setPolicy(policy('dry-run')),({setPolicy})=>setPolicy(policy('disabled'))]){
    const gh=mock({source:policy('enforce'),afterComment});
    await gh.reply(pullPayload);
    assert.equal(gh.closeCalls().length,0);
  }
});
test('closure failure does not falsely claim PR is closed',async()=>{
  const gh=mock({source:policy('enforce'),failClose:true});
  await assert.rejects(gh.reply(pullPayload),/403/);
  assert.equal(gh.isClosed(),false);
  assert.doesNotMatch(gh.comments[0].body,/was closed/);
});
test('maintain and admin roles bypass; write and read do not',async()=>{
  for(const role of ['maintain','admin','write','read']){
    const gh=mock({source:policy('enforce',true),permission:{permission:role==='maintain'?'write':role,role_name:role}});
    await gh.reply(pullPayload);
    assert.equal(gh.isClosed(),!['maintain','admin'].includes(role));
  }
  const gh=mock({source:policy('enforce',false),permission:{permission:'admin',role_name:'admin'}});
  await gh.reply(pullPayload);assert.equal(gh.isClosed(),true);
});
test('independent policy flags and cross-repository restriction',()=>{
  for(const [key,data] of [
    ['require-linked-issue',pr()],
    ['require-open-issue',pr([issue('alice','CLOSED')])],
    ['require-author-assignment',pr([issue('bob')])],
  ]) assert.equal(evaluateAuthorization(data,repo,parsePolicy('authorization:\n  '+key+': false')).status,'authorized');
});
test('forked external PR is authorized without collaborator access when assignment matches',async()=>{
  const gh=mock({source:policy('enforce'),current:pr([issue()])});
  assert.equal(await gh.reply(pullPayload),'authorized');
  assert.match(gh.comments[0].body,/Authorized/);
  assert.equal(gh.closeCalls().length,0);
  assert.ok(gh.calls.every(c=>!c.path.includes('/alice/project/')));
});
test('issue assignment change automatically revalidates linked PR without PR edit',async()=>{
  const gh=mock({current:pr([issue()])});
  await gh.reply(pullPayload);
  assert.equal(gh.comments.length,1);
  assert.match(gh.comments[0].body,/Authorized/);
  gh.setPR(pr([issue(null)]));
  assert.equal(await gh.reply(issuePayload,'issues'),'revalidated 1 linked PR(s)');
  assert.match(gh.comments[0].body,/no assignee/);
  gh.setPR(pr([issue()]));
  await gh.reply({...issuePayload,action:'assigned'},'issues');
  assert.equal(gh.comments.length,1);
  assert.match(gh.comments[0].body,/Authorized \(dry run\)/);
});
test('issue close and reopen revalidate; ignore unrelated events and PR issue representations',()=>{
  for(const action of ['assigned','unassigned','closed','reopened']) assert.equal(issueRevalidationRequested('issues',{...issuePayload,action}),true);
  assert.equal(issueRevalidationRequested('issues',{...issuePayload,action:'edited'}),false);
  assert.equal(issueRevalidationRequested('issue_comment',issuePayload),false);
  assert.equal(issueRevalidationRequested('issues',{...issuePayload,issue:{number:10,pull_request:{}}}),false);
});
test('linked PR discovery paginates, deduplicates, excludes closed and other-repo PRs',async()=>{
  const here={number:20,state:'OPEN',repository:{nameWithOwner:repo}};
  const gh=mock({links:[{nodes:[here,{...here,number:21,state:'CLOSED'}],pageInfo:{hasNextPage:true,endCursor:'next'}},connection([here,{...here,number:22,repository:{nameWithOwner:'else/project'}}])]});
  assert.equal(await gh.reply(issuePayload,'issues'),'revalidated 1 linked PR(s)');
  const pages=gh.calls.filter(c=>c.body?.query?.includes('CurupiraIssuePRs'));
  assert.deepEqual(pages.map(c=>c.body.variables.after),[null,'next']);
});
test('signed issues webhook routes to automatic revalidation',async t=>{
  const gh=mock();
  let resolve,reject;
  const done=new Promise((res,rej)=>{resolve=res;reject=rej;});
  const server=makeServer({secret:'secret',allowlist:new Set(['2']),reply:async(p,e)=>{try {resolve(await gh.reply(p,e));}catch(err){reject(err);throw err;}},logger:{info(){},error(){}}});
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  const body=JSON.stringify(issuePayload),signature='sha256='+createHmac('sha256','secret').update(body).digest('hex');
  const response=await fetch('http://127.0.0.1:'+server.address().port+'/webhook',{method:'POST',body,headers:{'x-hub-signature-256':signature,'x-github-delivery':'issue-1','x-github-event':'issues'}});
  assert.equal(response.status,202);
  assert.equal(await done,'revalidated 1 linked PR(s)');
  assert.equal(gh.comments.length,1);
});
