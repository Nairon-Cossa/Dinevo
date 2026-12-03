import {list,put,now} from '../db.js';
export function openRegister(db,t,actor){return list(db,t,'cashRegisters').find(x=>x.actor===actor&&x.status==='open');}
export function cashEntry(db,t,actor,amount,kind,reference,branch=''){if(!amount||!actor)return;const register=openRegister(db,t,actor);if(!register||register.branch!==branch)return;return put(db,t,'cashEntries',{register:register.id,actor,amount,kind,reference,branch,at:now()});}
export function registerSummary(db,t,r){const entries=list(db,t,'cashEntries').filter(x=>x.register===r.id);return {...r,entries,expected:r.opening+entries.reduce((n,x)=>n+x.amount,0)};}
