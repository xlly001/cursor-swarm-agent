import { createServer } from 'node:https';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { secureFetch, resolveAndVerifyEndpoint } from './endpoint-security.mjs';
const here=dirname(fileURLToPath(import.meta.url)); const qa=join(here,'..','..'); const tls=join(here,'tls');
let hits=0;
const server=createServer({key:readFileSync(join(tls,'server.key')),cert:readFileSync(join(tls,'server.crt'))},(req,res)=>{hits++; res.writeHead(200,{'content-type':'application/json'}); res.end('{"ok":true}');});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const port=server.address().port; const url=`https://127.0.0.1:${port}/v1/chat/completions`;
const resolved=await resolveAndVerifyEndpoint(url,{});
let status=null,code=null,bytes=null,error=null;
try { const response=await secureFetch(url,{method:'POST',body:'{}'},{timeoutMs:5000}); status=response.status; bytes=(await response.text()).length; }
catch(e){code=e.code;error=e.message;}
await new Promise(r=>server.close(r));
const result={expectedPerPrivacyDoc:'LLM_ENDPOINT_ADDRESS_BLOCKED',resolved,status,code,bytes,serverHits:hits,error,pass:false,note:'Default options have allowPrivateHttps=false, but it is unused. A trusted-CA loopback HTTPS request reached the local server.'};
writeFileSync(join(qa,'evidence/loopback-https-repro.json'),JSON.stringify(result,null,2)+'\n'); console.log(JSON.stringify(result,null,2));
