import {DatabaseSync} from 'node:sqlite';
import {existsSync,mkdirSync,copyFileSync,renameSync,unlinkSync} from 'node:fs';
import {resolve,dirname} from 'node:path';
const [file,flag]=process.argv.slice(2);if(!file||flag!=='--confirm-stopped'){console.error('Pare o servidor. Uso: npm run restore -- "caminho-da-copia.sqlite" --confirm-stopped');process.exit(1);}
const source=resolve(file),target=resolve(process.env.DATA_DIR||'./data','dinevo.sqlite');if(source===target||!existsSync(source))throw Error('Cópia inválida.');
const check=new DatabaseSync(source,{readOnly:true});try{const result=check.prepare('PRAGMA integrity_check').all();if(result.length!==1||Object.values(result[0])[0]!=='ok')throw Error('Cópia danificada.');for(const t of ['tenants','users','records','migrations'])if(!check.prepare('SELECT name FROM sqlite_master WHERE type=? AND name=?').get('table',t))throw Error('Não é uma cópia Dinevo.');}finally{check.close();}
mkdirSync(dirname(target),{recursive:true});if(existsSync(target+'-wal')||existsSync(target+'-shm'))throw Error('Existem ficheiros WAL/SHM. Encerre a aplicação correctamente; não os apague manualmente.');
const stamp=Date.now(),temp=target+'.restore-'+stamp;copyFileSync(source,temp);let old='';try{if(existsSync(target)){old=target+'.before-'+stamp;renameSync(target,old);}renameSync(temp,target);}catch(e){if(old&&!existsSync(target))renameSync(old,target);if(existsSync(temp))unlinkSync(temp);throw e;}console.log('Restaurado:',target,'Anterior:',old||'nenhum');console.log('Conserve a SECRET_KEY original. Execute npm test e valide os dados.');
