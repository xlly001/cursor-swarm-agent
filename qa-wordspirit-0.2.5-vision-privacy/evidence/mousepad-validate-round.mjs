#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [out, exitText] = process.argv.slice(2);
const exitCode = Number(exitText);
const errors=[]; let r=null;
try { r=JSON.parse(readFileSync(join(out,'applaunch-result.json'),'utf8')); } catch(e) { errors.push(e.message); }
const result=r?.result; const steps=result?.steps??[]; const actions=steps.map(s=>s.action?.action);
const launch=steps.find(s=>s.action?.action==='launch_app');
const file=r?.finalFile; const actual=existsSync(r?.editorOutput)?readFileSync(r.editorOutput):null;
const hash=b=>b?createHash('sha256').update(b).digest('hex'):null;
const expected='beca6335b20ff57ccc47403ef4d9e0b8fccb4442b3151c2e7d50050673d43172';
const unknown=r?.unknownProgram;
const checks=r?.checks??[]; const failed=checks.filter(c=>!c.ok).map(c=>c.name);
const gated=result?.annotations?.records?.filter(x=>['click','type','key'].includes(x.action))??[];
const clicks=steps.filter(s=>s.action?.action==='click');
const clickBindings=clicks.map(s=>({step:s.frameFingerprint,action:s.action?.frameFingerprint,model:s.modelEvidence?.frameFingerprint,match:!!s.frameFingerprint&&s.frameFingerprint===s.action?.frameFingerprint&&s.frameFingerprint===s.modelEvidence?.frameFingerprint}));
if(exitCode!==0) errors.push(`exit ${exitCode}`);
if(!r?.ok||failed.length) errors.push(`script failed ${failed.join('|')}`);
if(actions.join(',')!=='launch_app,click,type,key,done') errors.push(`actions ${actions.join(',')}`);
if(!launch||launch.approvedBy!=='button'||launch.testOnlyApproval!==false||!String(launch.approvalEvidenceId||'').startsWith('hud:')) errors.push('launch HUD/ticket approval missing');
if(launch?.preview?.ruleId!=='POL-107'||launch?.preview?.verdict!=='require_confirm') errors.push(`launch preview ${JSON.stringify(launch?.preview)}`);
if(launch?.execution?.verification!=='verified'||launch?.launchContext?.app!=='mousepad') errors.push('launch not verified/focused');
if(launch?.action?.appId!=='mousepad'||!Array.isArray(launch?.action?.args)||launch.action.args.length!==1||launch.action.args[0]!==r.editorOutput) errors.push('launch app/args mismatch');
if(actual?.length!==12||actual.toString('utf8')!=='你好世界'||hash(actual)!==expected||file?.bytes!==12||file?.sha256!==expected) errors.push('file mismatch');
if(result?.capturePipeline?.mode!=='persistent-dirty-jpeg-stream'||result?.capturePipeline?.decodeErrors!==0) errors.push('capture/decode');
if(gated.length!==3||!gated.every(x=>x.phase==='done'&&x.cleanKeyframeAt&&!x.error)) errors.push('annotations');
if(result?.annotations?.records?.some(x=>x.action==='launch_app')) errors.push('unexpected launch annotation');
if(!unknown?.zeroProcess||unknown?.preview?.error!=='APP_NOT_IN_LAUNCH_WHITELIST') errors.push(`unknown ${JSON.stringify(unknown)}`);
if(r?.vision?.desktopCapturerCalls!==0||!r?.vision?.requests?.every(q=>q.tools===null&&q.toolChoice===null)) errors.push('screenshot/tool path');
if(clickBindings.length!==1||clickBindings.some(x=>!x.match)) errors.push('click fingerprint');
const auditEvents=[]; const auditPath=[join(out,'audit.jsonl'),join(out,'live-vision','audit.jsonl')].find(existsSync);
if(auditPath) for(const line of readFileSync(auditPath,'utf8').split(/\r?\n/)) if(line.trim()) { try { auditEvents.push(JSON.parse(line)); } catch {} }
const sessionIds=[...new Set(auditEvents.map(e=>e.sessionId).filter(Boolean))];
const verdict={pass:errors.length===0,errors,exitCode,checks:`${checks.filter(c=>c.ok).length}/${checks.length}`,actions,launch:{rule:launch?.preview?.ruleId,verdict:launch?.preview?.verdict,approvedBy:launch?.approvedBy,approvalEvidenceId:launch?.approvalEvidenceId,testOnlyApproval:launch?.testOnlyApproval,execution:launch?.execution?.verification,window:launch?.launchContext?.windowId,appId:launch?.action?.appId,args:launch?.action?.args},file:{bytes:actual?.length,text:actual?.toString('utf8'),sha256:hash(actual)},annotations:{gated:gated.length,allClean:gated.every(x=>x.phase==='done'&&x.cleanKeyframeAt&&!x.error)},decodeErrors:result?.capturePipeline?.decodeErrors,unknown,desktopCapturerCalls:r?.vision?.desktopCapturerCalls,clickBindings,auditSessionIds:sessionIds};
writeFileSync(join(out,'qa-verdict.json'),JSON.stringify(verdict,null,2)+'\n');
console.log(JSON.stringify(verdict,null,2)); process.exitCode=verdict.pass?0:1;
