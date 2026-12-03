import {api,$,bindForm} from './shared.js';
const form=$('#register'),name=form.elements.restaurant,slug=form.elements.slug;
let manuallyEdited=false;
slug.addEventListener('input',()=>{manuallyEdited=true;});
name.addEventListener('input',()=>{if(!manuallyEdited)slug.value=name.value.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,60).replace(/-$/,'');});
const plan=new URLSearchParams(location.search).get('plan');if(['starter','professional','premium','enterprise'].includes(plan))form.elements.plan.value=plan;
bindForm(form,async(b,f)=>{await api('/register','POST',{...b,terms:f.elements.terms.checked});location.href='/app/dashboard';});
