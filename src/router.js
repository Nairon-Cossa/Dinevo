import {enforceBranchRoute} from './services/branch.js';
import {fail} from './security.js';
export const routes=[];
export function route(method,path,handler){const names=[];const regex=new RegExp('^'+path.replace(/:([\w]+)/g,(_,n)=>{names.push(n);return '([^/]+)';})+'$');routes.push({method,regex,names,handler});}
export async function dispatch(ctx){enforceBranchRoute(ctx);for(const r of routes){if(r.method!==ctx.req.method)continue;const match=r.regex.exec(ctx.url.pathname);if(!match)continue;ctx.params=Object.fromEntries(r.names.map((n,i)=>[n,decodeURIComponent(match[i+1])]));return await r.handler(ctx);}fail(404,'Não encontrado');}
