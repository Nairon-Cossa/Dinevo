import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setupSteps,chartDays} from '../public/js/workspace-model.js';
import {openDB} from '../src/db.js';
import {createServer} from '../src/server.js';
test('onboarding reflects actual identity, available products and active tables',()=>{
 assert.equal(setupSteps().filter(s=>s.done).length,0);
 assert.equal(setupSteps({description:'Restaurante',phone:'841234567',logo:'https://example.com/logo.png'},[{price:100,available:true}],[{active:true}]).filter(s=>s.done).length,4);
 assert.equal(setupSteps({},[{price:100,available:false}],[{active:false}]).filter(s=>s.done).length,0);
});
test('sales chart includes zero-sale dates and rejects unsupported ranges',()=>{
 assert.deepEqual(chartDays('2026-12-01','2026-12-03',[['2026-12-02',1000]]),[['2026-12-01',0],['2026-12-02',1000],['2026-12-03',0]]);
 assert.deepEqual(chartDays('2020-01-01','2026-12-03',[]),[]);
});
test('commercial homepage, login and signup are separate documents with correct actions',async()=>{
 const db=openDB(':memory:'),server=createServer(db);await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 try{const read=async path=>{const r=await fetch(base+path);assert.equal(r.status,200,path);return r.text();};const landing=await read('/');assert.match(landing,/href="\/login.html"/);assert.match(landing,/id="planos"/);assert.doesNotMatch(landing,/id="login"/);const login=await read('/login.html');assert.match(login,/id="login"/);assert.match(login,/id="otpField" hidden/);assert.match(login,/id="togglePassword"/);const registration=await read('/register.html');assert.match(registration,/name="terms" required/);assert.match(registration,/name="plan"/);assert.match(await read('/app/dashboard'),/id="navBackdrop"/);assert.match(await read('/js/workspace-model.js'),/export function setupSteps/);}finally{await new Promise(r=>server.close(r));db.close();}
});
