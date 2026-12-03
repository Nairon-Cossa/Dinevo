import {api,$,bindForm,msg} from './shared.js';
const reveal=()=>{const field=$('#otpField');field.hidden=false;$('#useOtp').hidden=true;field.querySelector('input').focus();};
$('#useOtp').onclick=reveal;
$('#togglePassword').onclick=()=>{const input=$('#loginPassword'),show=input.type==='password';input.type=show?'text':'password';$('#togglePassword').textContent=show?'Ocultar':'Mostrar';$('#togglePassword').setAttribute('aria-pressed',String(show));};
bindForm($('#login'),async d=>{try{const r=await api('/login','POST',d);location.href=r.role==='platform'?'/app/platform':'/app/dashboard';}catch(e){if(e.status===401&&/autenticadora|código/i.test(e.message))reveal();throw e;}});
