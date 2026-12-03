// Pure, testable presentation models. No authorization decisions here.
export function setupSteps(settings={},menu=[],tables=[]){
 const present=v=>typeof v==='string'&&!!v.trim();
 return [
 {title:'Identidade e contactos',detail:'Adicione a descrição e um contacto do restaurante.',done:present(settings.description)&&present(settings.phone),path:'/app/settings',action:'Configurar'},
 {title:'Logótipo',detail:'Adicione o logótipo para personalizar a carta digital.',done:present(settings.logo),path:'/app/settings',action:'Adicionar'},
 {title:'Carta digital',detail:'Adicione pelo menos um produto disponível com preço.',done:menu.some(x=>x.available!==false&&Number(x.price)>0),path:'/app/menu',action:'Adicionar produtos'},
 {title:'Mesas e códigos QR',detail:'Configure uma mesa activa e consulte o respectivo QR.',done:tables.some(x=>x.active!==false),path:'/app/tables',action:'Configurar mesas'}
 ];
}
export function chartDays(from,to,values){const start=Date.parse(from+'T00:00:00Z'),end=Date.parse(to+'T00:00:00Z'),map=new Map(values);if(!Number.isFinite(start)||!Number.isFinite(end)||end<start||end-start>365*86400000)return [];return Array.from({length:Math.round((end-start)/86400000)+1},(_,i)=>{const day=new Date(start+i*86400000).toISOString().slice(0,10);return [day,Math.max(0,Number(map.get(day))||0)];});}
