import { createHmac, timingSafeEqual, createSign } from 'node:crypto';
import { CONFIG_PATH, policyFromContent } from './config.js';
import { evaluateAuthorization, renderReport, REPORT_MARKER } from './policy.js';

export const HELP = '## curupira-bot — Help\n\ncurupira-bot is a contribution governance bot.\n\n| Command | Description |\n| --- | --- |\n| `/help` | Show available commands. |\n\nVersion 0.3.1 · Repository policy: .github/curupira-bot.yml (disabled, dry-run, or enforce). Missing configuration defaults to dry-run.';

export function validSignature(raw, signature, secret) {
  if (typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}

export function appJWT(appId, key, now = Math.floor(Date.now()/1000)) {
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const unsigned = `${encode({alg:'RS256',typ:'JWT'})}.${encode({iat:now-60,exp:now+540,iss:String(appId)})}`;
  return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(key,'base64url')}`;
}

export function helpRequested(event, payload) {
  return event === 'issue_comment' && payload?.action === 'created' &&
    payload.comment?.user?.type === 'User' && payload.comment.body?.trim() === '/help';
}

export function authorizationRequested(event, payload) {
  return event === 'pull_request' && ['opened','reopened','edited','ready_for_review','synchronize'].includes(payload?.action);
}

export function issueRevalidationRequested(event, payload) {
  return event === 'issues' && !payload?.issue?.pull_request &&
    ['assigned','unassigned','closed','reopened'].includes(payload?.action);
}

// Native GitHub links include manually linked issues. No arbitrary references,
// code snippets, user-provided URLs, or commit contents are interpreted.
export const PR_QUERY = `
query CurupiraAuthorization($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    pullRequest(number: $number) {
      state
      author { login }
      closingIssuesReferences(first: 100) {
        pageInfo { hasNextPage }
        nodes {
          number state repository { nameWithOwner }
          assignees(first: 100) {
            pageInfo { hasNextPage }
            nodes { login }
          }
        }
      }
    }
  }
}`;

export const ISSUE_QUERY = `
query CurupiraIssuePRs($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      closedByPullRequestsReferences(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { number state repository { nameWithOwner } }
      }
    }
  }
}`;

export function githubClient({appId, privateKey, fetchImpl = fetch}) {
  async function request(method, path, token, body, allowNotFound = false) {
    const response = await fetchImpl(`https://api.github.com${path}`, {
      method, headers:{Accept:'application/vnd.github+json', Authorization:`Bearer ${token}`, 'X-GitHub-Api-Version':'2026-03-10', 'User-Agent':'curupira-bot/0.3.1', 'Content-Type':'application/json'},
      ...(body === undefined ? {} : {body:JSON.stringify(body)}), signal: AbortSignal.timeout(8000), redirect:'error'
    });
    if (allowNotFound && response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub API returned ${response.status} (${method} ${path})`);
    return response.json();
  }

  function context(payload, number) {
    const installation = payload.installation?.id;
    const repo = payload.repository?.id;
    const owner = payload.repository?.owner?.login;
    const name = payload.repository?.name;
    if (![installation,repo,number].every(n=>Number.isSafeInteger(n)&&n>0) || !owner || !name) throw new Error('Invalid webhook identifiers');
    return {installation,repo,owner,name,number,path:`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`};
  }

  async function tokenFor(ctx) {
    const {token} = await request('POST', `/app/installations/${ctx.installation}/access_tokens`, appJWT(appId,privateKey), {repository_ids:[ctx.repo]});
    if (!token) throw new Error('Missing installation token');
    return token;
  }

  // Never update a comment simply because it has our marker: verify the app ID.
  async function findReport(ctx, token) {
    for (let page=1; page<=100; page++) {
      const comments = await request('GET', `${ctx.path}/issues/${ctx.number}/comments?per_page=100&page=${page}`, token);
      if (!Array.isArray(comments)) throw new Error('Invalid comments response');
      const report = comments.find(c => String(c.performed_via_github_app?.id) === String(appId)
        && c.body?.startsWith(REPORT_MARKER+'\n') && Number.isSafeInteger(c.id));
      if (report) return report;
      if (comments.length < 100) return null;
    }
    throw new Error('Comment search limit reached');
  }

  async function getPolicy(ctx, token) {
    // No ref override: GitHub always serves the repository default branch.
    const file = await request('GET', `${ctx.path}/contents/${CONFIG_PATH}`, token, undefined, true);
    return policyFromContent(file);
  }

  async function isMaintainer(ctx, token, login) {
    const permission = await request('GET', `${ctx.path}/collaborators/${encodeURIComponent(login)}/permission`, token, undefined, true);
    // Write access, organization membership and PR authorAssociation alone
    // are not enough. Only the standard maintain/admin roles bypass policy.
    return permission?.permission === 'admin' ||
      ['admin','maintain'].includes(permission?.role_name);
  }

  async function getDecision(ctx, token) {
    const policy = await getPolicy(ctx, token);
    if (policy.mode === 'disabled') return {policy,result:{status:'skipped',reasons:[]}};
    const response = await request('POST','/graphql',token,{query:PR_QUERY,variables:{owner:ctx.owner,name:ctx.name,number:ctx.number}});
    if (response.errors?.length || !response.data?.repository?.pullRequest) throw new Error('GitHub could not resolve PR authorization data');
    const repo = response.data.repository;
    const pr = repo.pullRequest;
    if (!['OPEN','CLOSED','MERGED'].includes(pr.state) || repo.nameWithOwner?.toLowerCase() !== (ctx.owner+'/'+ctx.name).toLowerCase()) {
      throw new Error('Incomplete or unexpected PR data');
    }
    const bypass = pr.state === 'OPEN' && policy['allow-maintainer-bypass'] && pr.author?.login
      ? await isMaintainer(ctx,token,pr.author.login) : false;
    return {policy,result:evaluateAuthorization(pr,repo.nameWithOwner,policy,bypass)};
  }

  async function writeReport(ctx,token,existing,body) {
    if (existing?.body === body) return existing;
    const report = existing
      ? await request('PATCH',`${ctx.path}/issues/comments/${existing.id}`,token,{body})
      : await request('POST',`${ctx.path}/issues/${ctx.number}/comments`,token,{body});
    if (!Number.isSafeInteger(report?.id)) throw new Error('Missing report comment ID');
    return report;
  }

  async function audit(payload) {
    const ctx = context(payload,payload.pull_request?.number);
    const token = await tokenFor(ctx);
    let {policy,result} = await getDecision(ctx,token);
    if (result.status === 'skipped') return result.status;
    let existing = await findReport(ctx,token);
    if (result.status === 'unauthorized' && policy.mode === 'enforce') {
      // Publish a reason first. Then independently re-fetch the policy and
      // current PR to reduce the chance of acting on stale authorization.
      existing = await writeReport(ctx,token,existing,renderReport(result,'enforce'));
      ({policy,result} = await getDecision(ctx,token));
      if (result.status === 'skipped') return 'enforcement cancelled';
      if (policy.mode === 'enforce' && result.status === 'unauthorized') {
        // Only this branch ever modifies PR state. Do not claim closure unless
        // confirmed by GitHub. No automatic reopen or merge is implemented.
        const closed = await request('PATCH',`${ctx.path}/pulls/${ctx.number}`,token,{state:'closed'});
        if (closed?.state !== 'closed' || closed.merged === true) throw new Error('PR closure not confirmed');
        await writeReport(ctx,token,existing,renderReport(result,'enforce',true));
        return 'unauthorized (closed)';
      }
    }
    const body = renderReport(result,policy.mode);
    if (existing?.body === body) return result.status + ' (unchanged)';
    await writeReport(ctx,token,existing,body);
    return result.status;
  }

  // Serialize all triggered audits per PR, including issue-triggered audits.
  const pending = new Map();
  async function scheduleAudit(payload) {
    const key = `${payload.repository?.id}:${payload.pull_request.number}`;
    const previous = pending.get(key) ?? Promise.resolve();
    const next = previous.catch(()=>{}).then(()=>audit(payload));
    pending.set(key,next);
    try { return await next; }
    finally { if (pending.get(key) === next) pending.delete(key); }
  }

  async function revalidateIssue(payload) {
    const ctx = context(payload,payload.issue?.number);
    const token = await tokenFor(ctx);
    if ((await getPolicy(ctx,token)).mode === 'disabled') return 'disabled';
    const numbers = new Set();
    const seenCursors = new Set();
    let after = null;
    do {
      const response = await request('POST','/graphql',token,{query:ISSUE_QUERY,variables:{owner:ctx.owner,name:ctx.name,number:ctx.number,after}});
      const links = response.data?.repository?.issue?.closedByPullRequestsReferences;
      if (response.errors?.length || !Array.isArray(links?.nodes) || !links.pageInfo) throw new Error('GitHub could not resolve linked PRs');
      for (const pr of links.nodes) {
        if (!pr?.repository?.nameWithOwner || !Number.isSafeInteger(pr.number)) throw new Error('Incomplete linked PR data');
        if (pr.state === 'OPEN' && pr.repository.nameWithOwner.toLowerCase() === (ctx.owner+'/'+ctx.name).toLowerCase()) numbers.add(pr.number);
      }
      after = links.pageInfo.hasNextPage ? links.pageInfo.endCursor : null;
      if (links.pageInfo.hasNextPage && (!after || seenCursors.has(after))) throw new Error('Invalid linked PR pagination');
      if (after) seenCursors.add(after);
    } while (after);
    const failures = [];
    // A failing PR must not prevent other linked PRs from being checked.
    for (const number of numbers) {
      try { await scheduleAudit({...payload,pull_request:{number}}); }
      catch (error) { failures.push('#'+number+': '+error.message); }
    }
    if (failures.length) throw new Error('Issue revalidation failures: '+failures.join('; '));
    return 'revalidated '+numbers.size+' linked PR(s)';
  }

  return async function reply(payload,event) {
    if (payload.pull_request) return scheduleAudit(payload);
    if (issueRevalidationRequested(event ?? 'issues',payload)) return revalidateIssue(payload);
    const ctx = context(payload,payload.issue?.number);
    const token = await tokenFor(ctx);
    await request('POST',`${ctx.path}/issues/${ctx.number}/comments`,token,{body:HELP});
    return 'help posted';
  };
}
