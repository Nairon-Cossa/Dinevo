import {get,rec} from '../db.js';
import {fail} from '../security.js';
export const assignment=(db,user)=>user?.id?get(db,'SELECT branch_id FROM user_branches WHERE user_id=?',user.id)?.branch_id||'':'';
export const branchFeatures=['orders','kitchen','payments','service'];
// Restricted staff may only use explicitly reviewed operational endpoints.
const allowed=[/^\/api\/manage\/(orders|kitchen|payments|service|pos-tables|table-board|notifications|cash-register)$/, /^\/api\/manage\/(payments|order-status|service)\/[^/]+$/, /^\/api\/manage\/table-board\/[^/]+\/(open|close)$/, /^\/api\/manage\/cash-register\/(open|close|movement)$/];
export function enforceBranchRoute(c){const b=assignment(c.db,c.user);if(!b)return; c.branch=b;if(c.url.pathname.startsWith('/api/manage/')&&!allowed.some(r=>r.test(c.url.pathname)))fail(403,'Acesso reservado à gestão central.');}
export function branchOf(c,t,record){return record?.branch|| (record?.tableId?rec(c.db,t,'tables',record.tableId)?.branch:'')||'';}
export function scoped(c,t,rows){return c.branch?rows.filter(r=>branchOf(c,t,r)===c.branch):rows;}
export function checkBranch(c,t,record){if(c.branch&&branchOf(c,t,record)!==c.branch)fail(404,'Registo não encontrado nesta filial.');return record;}
