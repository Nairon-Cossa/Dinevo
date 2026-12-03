import {test} from 'node:test';
import assert from 'node:assert/strict';
import {win32,posix} from 'node:path';
import {openDB} from '../src/db.js';
import {createServer} from '../src/server.js';
test('static path boundary works with Windows and POSIX paths',()=>{
 for(const p of [win32,posix]) {
  const root=p.resolve(p===win32?'C:\\Dinevo\\public':'/Dinevo/public');
  assert.ok(p.resolve(root,'./index.html').startsWith(root+p.sep));
  assert.ok(!p.resolve(root,'../public-private/secret.txt').startsWith(root+p.sep));
 }
});
test('frontend documents and static assets are served',async()=>{
 const db=openDB(':memory:');const server=createServer(db);
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+server.address().port;
 try {
 for(const [path,mime] of [['/','text/html'],['/app/dashboard','text/html'],['/r/demo','text/html'],['/css/app.css','text/css'],['/js/login.js','text/javascript'],['/manifest.webmanifest','application/manifest+json']]) {
  const response=await fetch(base+path);assert.equal(response.status,200,path);assert.ok(response.headers.get('content-type').startsWith(mime),path);assert.ok((await response.text()).length>0,path);
 }
 const bad=await fetch(base+'/%2e%2e%2fpackage.json');assert.equal(bad.status,404);
 }finally{await new Promise(r=>server.close(r));db.close();}
});
