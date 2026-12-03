import {randomBytes,scryptSync,timingSafeEqual,createHash} from 'node:crypto';
import {get,run,now} from './db.js';
import {plans,roles,active} from './plans.js';
export class HttpError extends Error{constructor(status,message){super(message);this.status=status;}}
export const fail=(s,m)=>{throw new HttpError(s,m)};
export const str=(v,max=200,min=0)=>{if(typeof v!=='string'||v.trim().length<min||v.trim().length>max)fail(400,'Texto inválido');return v.trim();};
export const integer=(v,min=0,max=1000000000)=>{if(!Number.isSafeInteger(v)||v<min||v>max)fail(400,'Número inválido');return v;};
export const choice=(v,opts)=>{if(!opts.includes(v))fail(400,'Opção inválida');return v;};
export const email=v=>{v=str(v,254,3).toLowerCase();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))fail(400,'Email inválido');return v;};
export const phone=v=>{v=str(v||'',25).replace(/[ +()-]/g,'');if(v&&!/^\d{8,15}$/.test(v))fail(400,'Telefone inválido');if(v.length===9)v='258'+v;return v;};
export function hashPassword(p){str(p,128,12);const salt=randomBytes(16).toString('hex');return salt+':'+scryptSync(p,salt,64).toString('hex');}
export function verifyPassword(p,hash){try{const [salt,key]=hash.split(':');return timingSafeEqual(scryptSync(p,salt,64),Buffer.from(key,'hex'));}catch{return false;}}
export const digest=v=>createHash('sha256').update(v).digest('hex');
export const token=()=>randomBytes(32).toString('base64url');
export function loginSession(db,user,res){const t=token();run(db,'DELETE FROM sessions WHERE expires<?',now());run(db,'INSERT INTO sessions VALUES(?,?,?)',digest(t),user.id,now()+12*3600000);res.setHeader('Set-Cookie',`dinevo=${t}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${process.env.NODE_ENV==='production'?'; Secure':''}`);}
export const cookie=req=>/\bdinevo=([A-Za-z0-9_-]+)(?:;|$)/.exec(req.headers.cookie||'')?.[1];
export function userFor(db,req){const t=cookie(req);if(!t)return null;return get(db,'SELECT u.id,u.tenant_id,u.email,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=? AND s.expires>? AND u.active=1',digest(t),now());}
export function canFeature(db,u,t,feature){if(get(db,'SELECT branch_id FROM user_branches WHERE user_id=?',u.id)&&!['orders','kitchen','payments','service'].includes(feature))return false;if(!plans[t.plan]?.features.includes(feature)||!roles[u.role]?.some(x=>x==='*'||x===feature))return false;const override=u.role==='owner'?null:get(db,'SELECT features FROM user_permissions WHERE user_id=?',u.id);return !override||JSON.parse(override.features).includes(feature);}
export function auth(ctx,feature,allowed){const u=ctx.user;if(!u)fail(401,'Inicie sessão');if(u.role==='platform')fail(403,'Conta da plataforma');const t=get(ctx.db,'SELECT * FROM tenants WHERE id=?',u.tenant_id);if(!active(t))fail(403,'Subscrição inactiva');if(feature&&!canFeature(ctx.db,u,t,feature))fail(403,'Não incluído no plano ou na função');if(allowed&&!allowed.includes(u.role))fail(403,'Permissão insuficiente');ctx.tenant=t;return t.id;}
export function platform(ctx){if(ctx.user?.role!=='platform')fail(403,'Acesso reservado à plataforma');}
export function publicTenant(ctx,slug,feature){const t=get(ctx.db,'SELECT * FROM tenants WHERE slug=?',slug);if(!active(t))fail(404,'Restaurante indisponível');if(feature&&!plans[t.plan]?.features.includes(feature))fail(403,'Serviço indisponível');return t;}
