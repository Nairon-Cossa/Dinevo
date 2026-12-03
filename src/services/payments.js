import {cashEntry,openRegister} from './cash.js';
import {list,rec,put,now,audit} from '../db.js';
import {plans} from '../plans.js';
import {day} from './retention.js';
import {onVisit,settleVoucher} from './benefits.js';
// Must be called inside the same transaction as validation and reconciliation.
export function settlePayment(db,tenant,o,parts,{actor=null,confirmConsent=false,action='payment.manual_confirmed'}={}){const t=tenant.id;
const cash=parts.filter(p=>p.method==='cash').reduce((n,p)=>n+p.amount,0);const register=actor&&openRegister(db,t,actor);if(register)cashEntry(db,t,actor,cash,'sale',o.id,register.branch);const reference=parts.length===1?parts[0].reference:'';let awarded=false,pointsEarned=0;if((o.phone||o.memberId)&&plans[tenant.plan].features.includes('loyalty')){const u=o.memberId?rec(db,t,'customers',o.memberId):list(db,t,'customers').find(x=>!x.member&&x.phone===o.phone),rate=JSON.parse(tenant.settings).pointsRate??1;pointsEarned=Math.floor(o.total/100*rate);const updated=put(db,t,'customers',{...u,name:o.name||u?.name||'',phone:o.phone,consent:(o.consent&&confirmConsent)||u?.consent||false,birthday:o.birthday||u?.birthday||'',points:(u?.points||0)+Math.floor(o.total/100*rate),visits:(u?.visits||0)+(u?.lastVisit&&day(u.lastVisit)===day(now())?0:1),lastVisit:now(),spent:(u?.spent||0)+o.total},u?.id);if(o.memberId)onVisit(db,t,o.memberId,u?.visits||0,updated.visits);awarded=true;}settleVoucher(db,t,o,'used');put(db,t,'orders',{...o,paymentStatus:'paid',paymentReference:reference,paymentParts:parts,method:parts.length===1?parts[0].method:'mixed',paidAt:now(),pointsAwarded:awarded,pointsEarned},o.id);audit(db,t,actor,action,o.id);
}
