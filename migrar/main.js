// APLI COP – Función unificada en Appwrite
// Reemplaza todas las Edge Functions de Supabase:
// app-auth, chef-conversaciones, groq-chat, recaptcha-verify, oauth
//
// Variables que tenés que cargar en Appwrite > Functions > Variables:
//   APPWRITE_FUNCTION_PROJECT_ID  (lo pone Appwrite solo)
//   APPWRITE_API_KEY              (clave de servidor con permisos de bases de datos)
//   GROQ_API_KEY                  clave de Groq
//   reCAPTCHA_SECRET              clave secreta de reCAPTCHA v2
//   BOT_DEFAULT_KEY               (opcional) clave de OpenAI u otro proveedor para imágenes
//   JWT_SECRET                    string largo y aleatorio para firmar los tokens (ej: 64 chars random)
//   ADMIN_EMAIL                   tu email, para que tengas acceso de admin
//
// Desplegá con: appwrite functions createDeployment --functionId=<id> --entrypoint=main.js --code=.

const { Client, TablesDB, ID, Query } = require('node-appwrite');
const { AsyncLocalStorage } = require('node:async_hooks');
const functionKeyStorage = new AsyncLocalStorage();

const PROJECT_ID  = process.env.APPWRITE_FUNCTION_PROJECT_ID || '';
const API_KEY     = process.env.APPWRITE_API_KEY || ''; // respaldo para ejecuciones locales
const GROQ_KEY    = process.env.GROQ_API_KEY || '';
const RC_SECRET   = process.env.reCAPTCHA_SECRET || '';
const JWT_SECRET  = process.env.JWT_SECRET || '';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').toLowerCase();
const PUSH_VAPID_PUBLIC_KEY = process.env.PUSH_VAPID_PUBLIC_KEY || '';
const PUSH_VAPID_PRIVATE_KEY = process.env.PUSH_VAPID_PRIVATE_KEY || '';
const PUSH_VAPID_SUBJECT = process.env.PUSH_VAPID_SUBJECT || 'https://aplicop.com.ar';
let webPushInstance = null;
const BANK_NAME = process.env.BANK_NAME || '';
const BANK_ALIAS = process.env.BANK_ALIAS || '';
const BANK_CBU = process.env.BANK_CBU || '';
const BANK_HOLDER = process.env.BANK_HOLDER || '';
const BANK_CUIT = process.env.BANK_CUIT || '';
const APLI_TRAMITE_URL = process.env.APLI_TRAMITE_URL || 'https://www.aplicop.com.ar/tramite.html';
const AW_ENDPOINT = 'https://sfo.cloud.appwrite.io/v1';
const DB_ID       = 'aplicop';   // ID del database en Appwrite (ver instrucciones)

// IDs de tablas en Appwrite (crear con el config.json que te paso por separado)
const T = {
  usuarios:          'usuarios',
  pedidos:           'pedidos',
  conversaciones:    'conversaciones',
  conversaciones_chat: 'conversaciones_chat',
  presencia:         'presencia',
  actualizaciones:   'actualizaciones',
  config_bot:        'config_bot',
  perfiles:          'perfiles',
  grupos:            'grupos',
  solicitudes:       'solicitudes',
  alertas_bot:       'alertas_bot',
  subidos:           'subidos',
  oauth_apps:        'oauth_apps',
  oauth_secrets:     'oauth_secrets',
  oauth_codes:       'oauth_codes',
  oauth_tokens:      'oauth_tokens',
  tarjetas:          'tarjetas',
  pagos_tarjetas:    'pagos_tarjetas',
  billeteras:        'billeteras',
  movimientos:       'movimientos',
  pagos:              'pagos',
  retiros:            'retiros',
  reclamos:           'reclamos',
};

const enc = new TextEncoder();

// ── Appwrite client con clave de servidor ──
function mkClient() {
  // En Appwrite Cloud, usar la clave efímera recibida en cada ejecución.
  // AsyncLocalStorage evita mezclar claves si hay solicitudes concurrentes.
  const key = functionKeyStorage.getStore() || API_KEY;
  if (!key) throw new Error('No se recibió la clave efímera x-appwrite-key de Appwrite.');
  return new Client().setEndpoint(AW_ENDPOINT).setProject(PROJECT_ID).setKey(key);
}
function mkDB() {
  // APLI COP usa TablesDB (tablas/filas), no la API antigua Documents.
  const tables = new TablesDB(mkClient());
  return {
    async listDocuments(databaseId, tableId, queries = []) {
      const result = await tables.listRows({ databaseId, tableId, queries });
      return { ...result, documents: result.rows || [] };
    },
    getDocument(databaseId, tableId, documentId) {
      return tables.getRow({ databaseId, tableId, rowId: documentId });
    },
    createDocument(databaseId, tableId, documentId, data) {
      return tables.createRow({ databaseId, tableId, rowId: documentId, data });
    },
    updateDocument(databaseId, tableId, documentId, data) {
      return tables.updateRow({ databaseId, tableId, rowId: documentId, data });
    },
    deleteDocument(databaseId, tableId, documentId) {
      return tables.deleteRow({ databaseId, tableId, rowId: documentId });
    }
  };
}

// ── JWT mínimo (HMAC-SHA256) ──
async function sign(payload) {
  const key = await crypto.subtle.importKey('raw', enc.encode(JWT_SECRET), { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
  const h = btoa(JSON.stringify({ alg:'HS256', typ:'JWT' })).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
  const p = btoa(JSON.stringify(payload)).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(h+'.'+p)));
  const s = btoa(String.fromCharCode(...sig)).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
  return h+'.'+p+'.'+s;
}
async function verify(token) {
  try {
    const [h, p, s] = String(token||'').split('.');
    const key = await crypto.subtle.importKey('raw', enc.encode(JWT_SECRET), { name:'HMAC', hash:'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('HMAC', key, Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')), c=>c.charCodeAt(0)), enc.encode(h+'.'+p));
    if (!ok) return null;
    const pl = JSON.parse(atob(p.replace(/-/g,'+').replace(/_/g,'/')));
    if (pl.exp && pl.exp < Date.now()/1000) return null;
    return pl;
  } catch(_) { return null; }
}
async function sha256hex(s) {
  const b = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)));
  return Array.from(b).map(x=>x.toString(16).padStart(2,'0')).join('');
}
function rand(n) { const a=new Uint8Array(n); crypto.getRandomValues(a); return Array.from(a).map(x=>x.toString(16).padStart(2,'0')).join(''); }


// Node.js 22 / Appwrite request compatibility
function getHeader(req, name) {
  const headers = req.headers || {};
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const key = Object.keys(headers).find(k => k.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key]) : '';
}

// ── Helpers de respuesta ──
const CORS = { 'Access-Control-Allow-Origin':'*', 'Access-Control-Allow-Headers':'content-type,authorization,x-appwrite-key', 'Access-Control-Allow-Methods':'POST,GET,OPTIONS' };
function json(d, status=200) { return new Response(JSON.stringify(d), { status, headers:{ ...CORS, 'Content-Type':'application/json', 'Cache-Control':'no-store' }}); }

// ── Autenticación de usuario (token APLI COP) ──
async function checkToken(tok) {
  if (!tok) return null;
  const pl = await verify(tok);
  if (!pl || !pl.email) return null;
  return { email: pl.email, nombre: pl.nombre || '' };
}

// Web Push: las suscripciones se guardan como filas reservadas en conversaciones_chat,
// sin agregar tablas ni modificar el esquema existente.
function getWebPush() {
  if (!PUSH_VAPID_PUBLIC_KEY || !PUSH_VAPID_PRIVATE_KEY) return null;
  if (!webPushInstance) {
    const webpush = require('web-push');
    webpush.setVapidDetails(PUSH_VAPID_SUBJECT, PUSH_VAPID_PUBLIC_KEY, PUSH_VAPID_PRIVATE_KEY);
    webPushInstance = webpush;
  }
  return webPushInstance;
}
function pushRowKey(email) { return '__push__|' + String(email || '').trim().toLowerCase(); }
async function pushGetSubscriptions(db, email) {
  const found = await db.listDocuments(DB_ID, T.conversaciones_chat, [Query.equal('llave', pushRowKey(email)), Query.limit(1)]);
  const row = found.documents?.[0] || null;
  let list = row?.mensajes || [];
  if (typeof list === 'string') { try { list = JSON.parse(list || '[]'); } catch (_) { list = []; } }
  return { row, list: Array.isArray(list) ? list : [] };
}
const PUSH_PREF_KEYS = ['message','group','call','request','assistant','updates','other'];
function cleanPushPreferences(value, fallback={}) {
  const out = {};
  for (const key of PUSH_PREF_KEYS) out[key] = typeof value?.[key] === 'boolean' ? value[key] : (typeof fallback?.[key] === 'boolean' ? fallback[key] : true);
  return out;
}
async function pushSubscribe({ token='', subscription={}, preferences={} }) {
  const user = await checkToken(token);
  if (!user) return json({ ok:false, error:'Sesión inválida.' }, 401);
  const endpoint = String(subscription?.endpoint || '');
  const keys = subscription?.keys || {};
  if (!/^https:\/\//i.test(endpoint) || !keys.p256dh || !keys.auth) return json({ ok:false, error:'Suscripción Push inválida.' }, 400);
  const db = mkDB(), current = await pushGetSubscriptions(db, user.email);
  const previous = current.list.find(x => x && x.endpoint === endpoint);
  const clean = { endpoint, keys:{ p256dh:String(keys.p256dh), auth:String(keys.auth) }, expirationTime:subscription.expirationTime || null, preferences:cleanPushPreferences(preferences, previous?.preferences), updatedAt:new Date().toISOString() };
  const list = current.list.filter(x => x && x.endpoint !== endpoint);
  list.push(clean);
  const row = { mensajes:JSON.stringify(list.slice(-10)), participantes:JSON.stringify([user.email]), actualizado_en:new Date().toISOString() };
  if (current.row) await db.updateDocument(DB_ID, T.conversaciones_chat, current.row.$id, row);
  else await db.createDocument(DB_ID, T.conversaciones_chat, ID.unique(), { llave:pushRowKey(user.email), ...row });
  return json({ ok:true, devices:list.length, configured:!!(PUSH_VAPID_PUBLIC_KEY && PUSH_VAPID_PRIVATE_KEY) });
}
async function pushPreferences({ token='', endpoint='', preferences={} }) {
  const user = await checkToken(token);
  if (!user) return json({ ok:false, error:'Sesión inválida.' }, 401);
  if (!String(endpoint || '').startsWith('https://')) return json({ ok:false, error:'Dispositivo inválido.' }, 400);
  const db = mkDB(), current = await pushGetSubscriptions(db, user.email);
  let found = false;
  const list = current.list.map(sub => {
    if (!sub || sub.endpoint !== endpoint) return sub;
    found = true;
    return { ...sub, preferences:cleanPushPreferences(preferences, sub.preferences), updatedAt:new Date().toISOString() };
  });
  if (!found) return json({ ok:false, error:'Este dispositivo todavía no tiene notificaciones activadas.' }, 404);
  await db.updateDocument(DB_ID, T.conversaciones_chat, current.row.$id, { mensajes:JSON.stringify(list), actualizado_en:new Date().toISOString() });
  return json({ ok:true });
}
async function pushUnsubscribe({ token='', endpoint='' }) {
  const user = await checkToken(token);
  if (!user) return json({ ok:false, error:'Sesión inválida.' }, 401);
  const db = mkDB(), current = await pushGetSubscriptions(db, user.email);
  const list = current.list.filter(x => x && x.endpoint !== String(endpoint || ''));
  if (current.row) {
    if (list.length) await db.updateDocument(DB_ID, T.conversaciones_chat, current.row.$id, { mensajes:JSON.stringify(list), actualizado_en:new Date().toISOString() });
    else await db.deleteDocument(DB_ID, T.conversaciones_chat, current.row.$id);
  }
  return json({ ok:true });
}
async function pushDispatch(email, notification) {
  try {
    const webpush = getWebPush();
    if (!webpush) return 0;
    const db = mkDB(), current = await pushGetSubscriptions(db, email);
    if (!current.list.length) return 0;
    const kind = String(notification?.kind || 'general').slice(0,30);
    const category = ({ message:'message', group_message:'group', call:'call', video_call:'call', request:'request', assistant:'assistant', order:'updates', update:'updates', general:'other' })[kind] || 'other';
    const payload = JSON.stringify({
      title:String(notification?.title || 'APLI COP').slice(0,80),
      body:String(notification?.body || 'Tenés una novedad.').slice(0,180),
      url:String(notification?.url || '/').slice(0,300),
      tag:String(notification?.tag || 'aplicop').slice(0,100),
      kind,
      category
    });
    const kept = [];
    let sent = 0;
    for (const sub of current.list) {
      if (!sub || !sub.endpoint) continue;
      kept.push(sub);
      const preferences = cleanPushPreferences(sub.preferences);
      if (preferences[category] === false) continue;
      try { await webpush.sendNotification(sub, payload, { TTL:120, urgency:kind==='call' || kind==='video_call'?'high':'normal' }); sent++; }
      catch (e) { if (e?.statusCode === 404 || e?.statusCode === 410) kept.pop(); }
    }
    if (current.row && kept.length !== current.list.length) {
      if (kept.length) await db.updateDocument(DB_ID,T.conversaciones_chat,current.row.$id,{mensajes:JSON.stringify(kept),actualizado_en:new Date().toISOString()});
      else await db.deleteDocument(DB_ID,T.conversaciones_chat,current.row.$id);
    }
    return sent;
  } catch (e) {
    console.warn('[APLI COP] Web Push:', e?.message || e);
    return 0;
  }
}
async function pushConfig({ token='' }) {
  const user = await checkToken(token);
  if (!user) return json({ ok:false, error:'Sesión inválida.' }, 401);
  return json({ ok:true, publicKey:PUSH_VAPID_PUBLIC_KEY, configured:!!(PUSH_VAPID_PUBLIC_KEY && PUSH_VAPID_PRIVATE_KEY) });
}

async function pushGroupChatMessage(db, key, beforeRaw, afterRaw, sender) {
  if (!String(key || '').startsWith('g:')) return;
  const parse = value => {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') { try { const a=JSON.parse(value || '[]'); return Array.isArray(a)?a:[]; } catch (_) {} }
    return [];
  };
  const before=parse(beforeRaw), after=parse(afterRaw);
  if (!after.length) return;
  const last=after[after.length-1];
  const previous=before[before.length-1];
  if (!last || String(last.from || '').toLowerCase() !== String(sender || '').toLowerCase()) return;
  if (previous && String(previous.id || '') === String(last.id || '') && before.length >= after.length) return;
  try {
    const group=await db.getDocument(DB_ID,T.grupos,String(key).slice(2));
    let members=group.miembros || [];
    if (typeof members==='string') { try { members=JSON.parse(members || '[]'); } catch (_) { members=[]; } }
    if (!Array.isArray(members)) members=[];
    const body=String(last.text || (last.type==='audio'?'🎤 Audio':last.type==='image'?'🖼️ Imagen':last.type==='video'?'🎥 Video':'Nuevo mensaje')).slice(0,140);
    for (const member of new Set(members.map(x=>String(x||'').toLowerCase()).filter(x=>x && x!==String(sender||'').toLowerCase()))) {
      if (member.includes('@')) await pushDispatch(member,{title:'Mensaje en grupo',body,url:'/',tag:'apli-group-'+key+'-'+String(last.id||Date.now()),kind:'group_message'});
    }
  } catch (e) { console.warn('[APLI COP] Aviso de grupo:',e?.message||e); }
}


// ───────────────────────────────────────────────
//  ROUTER
// ───────────────────────────────────────────────
async function handleRequest({ req }) {
  if (req.method === 'OPTIONS') return json({}, 204);

  let body = {};
  try { body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {}); } catch(_){}

  const path  = (req.path || '/').replace(/^\/+/,'');
  const action= body.action || path;
  const hasFunctionKey = !!(functionKeyStorage.getStore() || API_KEY);
  if (!PROJECT_ID || !hasFunctionKey || !JWT_SECRET || JWT_SECRET.length < 32) return json({ error:'Configuración incompleta: revisá APPWRITE_FUNCTION_PROJECT_ID, la clave de función de Appwrite y JWT_SECRET (mínimo 32 caracteres).' }, 500);

  // ── Rutas públicas de OAuth (GET) ──
  if (path === 'token')    return await oauthToken(body, req);
  if (path === 'userinfo') return await oauthUserinfo(req);

  try {
    switch(action) {
      // ───── administración APLI COP ─────
      case 'admin_login': return await adminLogin(body);
      case 'admin_data':  return await adminData(body);
      case 'admin_user_delete': return await adminUserDelete(body);
      case 'admin_chat_add': return await adminChatAdd(body);
      case 'user_data': return await userData(body);
      case 'user_chat_add': return await userChatAdd(body);
      case 'call_signal_send': return await callSignalSend(body);
      case 'call_signal_poll': return await callSignalPoll(body);
      case 'call_signal_ack': return await callSignalAck(body);
      case 'push_config': return await pushConfig(body);
      case 'push_subscribe': return await pushSubscribe(body);
      case 'push_preferences': return await pushPreferences(body);
      case 'push_unsubscribe': return await pushUnsubscribe(body);

      // ───── trámites ─────
      case 'tramite_auth': return await tramiteAuth(body);
      case 'tramite_oauth_session': return await tramiteOAuthSession(body);
      case 'tramite_data': return await tramiteData(body);
      case 'wallet_info': return await walletInfo(body);
      case 'wallet_historial': return await walletHistorial(body);
      case 'wallet_solicitar_carga': return await walletSolicitarCarga(body);
      case 'wallet_admin_listar': return await walletAdminListar(body);
      case 'wallet_admin_resolver': return await walletAdminResolver(body);

      // ───── app-auth ─────
      case 'register':    return await authRegister(body);
      case 'login':       return await authLogin(body);
      case 'me':          return await authMe(body);
      case 'nombres':     return await authNombres(body);

      // ───── chef-conversaciones ─────
      case 'create':          return await convCreate(body);
      case 'list':            return await convList(body);
      case 'messages':        return await convMessages(body);
      case 'add_message':     return await convAddMessage(body);
      case 'set_title':       return await convSetTitle(body);

      // ───── groq-chat ─────
      case 'chat':        return await groqChat(body);

      // ───── recaptcha-verify ─────
      case 'recaptcha':   return await rcVerify(body);

      // ───── oauth (gestión de apps) ─────
      case 'app_list':        return await oaAppList(body);
      case 'app_save':        return await oaAppSave(body);
      case 'app_delete':      return await oaAppDelete(body);
      case 'secret_new':      return await oaSecretNew(body);
      case 'secret_delete':   return await oaSecretDelete(body);
      case 'tokens_revoke':   return await oaTokensRevoke(body);
      case 'authorize_info':  return await oaAuthorizeInfo(body);
      case 'authorize_grant': return await oaAuthorizeGrant(body);
      case 'authorize_deny':  return await oaAuthorizeDeny(body);

      default: return json({ error: 'accion_desconocida' }, 400);
    }
  } catch(e) {
    console.error('apli-fn:', e?.message || e);
    return json({ error: 'Error interno' }, 500);
  }
};

// ═══════════════════════════════════════════════
// Señalización de llamadas WebRTC mediante Appwrite, sin Realtime de Supabase.
const callSignalLocks = new Map();
function withCallSignalLock(email, work) {
  const key=String(email||'').toLowerCase();
  const prev=callSignalLocks.get(key)||Promise.resolve();
  const current=prev.then(work,work);
  callSignalLocks.set(key,current.then(()=>undefined,()=>undefined));
  return current;
}
function callInboxKey(email) { return '__call__|' + String(email||'').toLowerCase(); }
async function callSignalSend({token='',to='',signal={}}) {
  const user=await checkToken(token);
  if(!user) return json({ok:false,error:'Sesión inválida.'},401);
  to=String(to||'').trim().toLowerCase();
  if(!to || to===user.email.toLowerCase() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return json({ok:false,error:'Destinatario inválido.'},400);
  if(!signal || typeof signal!=='object' || Array.isArray(signal)) return json({ok:false,error:'Señal inválida.'},400);
  const type=String(signal.t||'');
  const allowedTypes=['invite','accept','reject','end','group_invite','group_join','group_offer','group_answer','group_leave','group_end'];
  if(!allowedTypes.includes(type)) return json({ok:false,error:'Tipo de señal no permitido.'},400);
  const clean={t:type};
  if(type==='invite') {
    clean.video=!!signal.video;
    clean.sdp=String(signal.sdp||'');
    if(!clean.sdp || clean.sdp.length>100000) return json({ok:false,error:'Oferta de llamada inválida.'},400);
  } else if(type==='accept') {
    clean.sdp=String(signal.sdp||'');
    if(!clean.sdp || clean.sdp.length>100000) return json({ok:false,error:'Respuesta de llamada inválida.'},400);
  } else if(type==='reject') {
    clean.reason=['busy','nomedia'].includes(String(signal.reason||''))?String(signal.reason):'';
  } else if(type.startsWith('group_')) {
    clean.room=String(signal.room||'').slice(0,100);
    if(!clean.room) return json({ok:false,error:'Sala grupal inválida.'},400);
    if(type==='group_invite') {
      clean.video=!!signal.video;
      clean.members=Array.isArray(signal.members)?Array.from(new Set(signal.members.map(x=>String(x||'').trim().toLowerCase()).filter(x=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x)))).slice(0,30):[];
    } else if(type==='group_offer'||type==='group_answer') {
      clean.sdp=String(signal.sdp||'');
      if(!clean.sdp||clean.sdp.length>100000) return json({ok:false,error:'Descripción WebRTC grupal inválida.'},400);
    }
  }
  const db=mkDB(), inboxKey=callInboxKey(to), now=new Date().toISOString();
  const event={id:rand(16),from:user.email,fromName:String(user.nombre||user.email).slice(0,80),to,created_at:now,...clean};
  return await withCallSignalLock(to,async()=>{
    const found=await db.listDocuments(DB_ID,T.conversaciones_chat,[Query.equal('llave',inboxKey),Query.limit(1)]);
    const existing=found.documents?.[0]||null;
    let messages=existing?.mensajes||[];
    if(typeof messages==='string'){try{messages=JSON.parse(messages||'[]');}catch(_){messages=[];}}
    if(!Array.isArray(messages)) messages=[];
    messages=messages.filter(x=>x&&x.created_at&&Date.now()-new Date(x.created_at).getTime()<120000);
    messages.push(event);
    const row={mensajes:JSON.stringify(messages.slice(-100)),participantes:JSON.stringify([to]),actualizado_en:now};
    if(existing) await db.updateDocument(DB_ID,T.conversaciones_chat,existing.$id,row);
    else await db.createDocument(DB_ID,T.conversaciones_chat,ID.unique(),{llave:inboxKey,...row});
    if (type === 'invite' || type === 'group_invite') {
      const isGroup = type === 'group_invite';
      await pushDispatch(to, { title:isGroup?'Invitación a llamada grupal':'Llamada entrante', body:(user.nombre || user.email) + (isGroup?' te invitó a una llamada grupal.':' te está llamando.'), url:'/', tag:'apli-call-'+event.id, kind:'call' });
    }
    return json({ok:true,id:event.id});
  });
}
async function callSignalPoll({token=''}) {
  const user=await checkToken(token);
  if(!user) return json({ok:false,error:'Sesión inválida.'},401);
  const db=mkDB(), inboxKey=callInboxKey(user.email);
  const found=await db.listDocuments(DB_ID,T.conversaciones_chat,[Query.equal('llave',inboxKey),Query.limit(1)]);
  const row=found.documents?.[0];
  if(!row) return json({ok:true,signals:[]});
  let messages=row.mensajes||[];
  if(typeof messages==='string'){try{messages=JSON.parse(messages||'[]');}catch(_){messages=[];}}
  if(!Array.isArray(messages)) messages=[];
  const now=Date.now();
  const signals=messages.filter(x=>x&&String(x.to||'').toLowerCase()===user.email.toLowerCase()&&x.created_at&&now-new Date(x.created_at).getTime()<120000).slice(0,50);
  return json({ok:true,signals});
}
async function callSignalAck({token='',ids=[]}) {
  const user=await checkToken(token);
  if(!user) return json({ok:false,error:'Sesión inválida.'},401);
  const wanted=new Set((Array.isArray(ids)?ids:[]).map(x=>String(x)).filter(Boolean).slice(0,100));
  if(!wanted.size) return json({ok:true});
  const db=mkDB(), inboxKey=callInboxKey(user.email);
  return await withCallSignalLock(user.email,async()=>{
    const found=await db.listDocuments(DB_ID,T.conversaciones_chat,[Query.equal('llave',inboxKey),Query.limit(1)]);
    const row=found.documents?.[0];
    if(!row) return json({ok:true});
    let messages=row.mensajes||[];
    if(typeof messages==='string'){try{messages=JSON.parse(messages||'[]');}catch(_){messages=[];}}
    if(!Array.isArray(messages)) messages=[];
    const remaining=messages.filter(x=>!(x&&String(x.to||'').toLowerCase()===user.email.toLowerCase()&&wanted.has(String(x.id||''))));
    if(remaining.length!==messages.length) await db.updateDocument(DB_ID,T.conversaciones_chat,row.$id,{mensajes:JSON.stringify(remaining),actualizado_en:new Date().toISOString()});
    return json({ok:true});
  });
}

// ═══════════════════════════════════════════════
//  ADMINISTRACIÓN Y DATOS DEL PANEL
//  admin_login y admin_data son acciones de la función.
// ═══════════════════════════════════════════════
const ADMIN_TABLES = new Set([
  'usuarios','presencia','conversaciones','conversaciones_chat','pedidos','actualizaciones',
  'config_bot','configuracion_del_bot','perfiles','grupos','solicitudes',
  'alertas_bot','subidos','tramites','tramite_mensajes'
]);

function normalizeTable(name) {
  const n = String(name || '');
  if (n === 'configuracion_del_bot') return T.config_bot;
  return ADMIN_TABLES.has(n) ? n : '';
}

async function adminUserByEmail(email) {
  const db = mkDB();
  const r = await db.listDocuments(DB_ID, T.usuarios, [
    Query.equal('email', String(email || '').toLowerCase()), Query.limit(1)
  ]);
  return r.documents[0] || null;
}

async function adminLogin({ email='', password='' }) {
  email = String(email || '').trim().toLowerCase();
  password = String(password || '');
  if (!email || !password) return json({ ok:false, error:'Completá el correo y la contraseña.' }, 400);
  const u = await adminUserByEmail(email);
  if (!u || u.password_hash !== await sha256hex(password + 'apli')) {
    return json({ ok:false, error:'Correo o contraseña incorrectos.' }, 401);
  }
  const allowed = (ADMIN_EMAIL && email === ADMIN_EMAIL) || u.admin === true;
  if (!allowed) return json({ ok:false, error:'Esta cuenta no tiene permisos de administrador.' }, 403);
  const token = await sign({ email, nombre:u.nombre || '', role:'admin', exp:Math.floor(Date.now()/1000) + 8*60*60 });
  return json({ ok:true, token, email, nombre:u.nombre || '' });
}

async function requireAdmin(token) {
  const pl = await verify(token);
  if (!pl || !pl.email || pl.role !== 'admin') return null;
  const u = await adminUserByEmail(pl.email);
  if (!u || !((ADMIN_EMAIL && pl.email === ADMIN_EMAIL) || u.admin === true)) return null;
  return { email:pl.email, user:u };
}

function buildQueries(filters) {
  const out = [];
  for (const f of (Array.isArray(filters) ? filters : [])) {
    if (!f || !f.field || f.field === 'id' || f.op === 'or') continue;
    if (f.op === 'equal') out.push(Query.equal(f.field, f.value));
    else if (f.op === 'notEqual') out.push(Query.notEqual(f.field, f.value));
    else if (f.op === 'contains') out.push(Query.contains(f.field, f.value));
  }
  return out;
}

function matchesFilters(doc, filters) {
  return (Array.isArray(filters) ? filters : []).every(f => {
    if (!f || !f.field) return true;
    const value = f.field === 'id' ? doc.$id : doc[f.field];
    if (f.op === 'equal') return Array.isArray(f.value) ? f.value.includes(value) : value === f.value;
    if (f.op === 'notEqual') return value !== f.value;
    if (f.op === 'contains') {
      if (Array.isArray(value)) return value.includes(f.value);
      if (f.field === 'miembros' && typeof value === 'string') {
        try { const parsed=JSON.parse(value); if (Array.isArray(parsed)) return parsed.includes(f.value); } catch (_) {}
      }
      return String(value || '').includes(String(f.value));
    }
    if (f.op === 'or') return (f.filters || []).some(x => doc[x.field] === x.value);
    return true;
  });
}

async function listAllDocuments(db, collection, queries, max=500, startOffset=0) {
  const docs = [];
  let offset = Math.max(0, Number(startOffset) || 0);
  while (docs.length < max) {
    const take = Math.min(100, max - docs.length);
    const r = await db.listDocuments(DB_ID, collection, [...queries, Query.limit(take), Query.offset(offset)]);
    docs.push(...r.documents);
    if (r.documents.length < take || offset + docs.length >= r.total) break;
    offset += r.documents.length;
  }
  return docs;
}

// Acceso de datos para la aplicación de usuarios. Cada tabla tiene alcance limitado por sesión.
async function userData({ token='', table='', op='select', data={}, filters=[], limit=200, offset=0, orderBy='', descending=true, id='', conflict='' }) {
  const user = await checkToken(token);
  if (!user) return json({ data:null, error:'Sesión inválida.' }, 401);
  const email = user.email.toLowerCase();
  const aliases = { configuracion_del_bot:'config_bot' };
  const name = aliases[String(table)] || String(table || '');
  const allowed = new Set(['actualizaciones','conversaciones_chat','pedidos','presencia','config_bot','perfiles','conversaciones','grupos','solicitudes','alertas_bot']);
  if (!allowed.has(name) || !T[name]) return json({ data:null, error:'Tabla no permitida.' }, 403);
  if (name === 'actualizaciones' && op !== 'select') return json({ data:null, error:'Solo lectura.' }, 403);
  if (name === 'config_bot' && op !== 'select') return json({ data:null, error:'Solo lectura.' }, 403);
  const db = mkDB();
  const dbFilters = name === 'grupos' ? (Array.isArray(filters) ? filters.filter(f => !(f && f.field === 'miembros' && f.op === 'contains')) : []) : filters;
  // miembros se guarda como JSON dentro de un campo String; no usar Query.contains de Appwrite
  // porque compara el valor completo y puede ocultar el grupo al creador cuando se suma otro miembro.
  const docs = await listAllDocuments(db, T[name], buildQueries(dbFilters), Math.max(1,Math.min(500,Number(limit)||200)), Math.max(0,Number(offset)||0));
  // Las conversaciones de grupo usan la clave g:<id>; validar contra los miembros reales.
  let allowedGroupChatKeys = new Set();
  if (name === 'conversaciones_chat') {
    const groupDocs = await listAllDocuments(db, T.grupos, [], 500, 0);
    for (const group of groupDocs) {
      let members = group.miembros || [];
      if (typeof members === 'string') { try { members = JSON.parse(members || '[]'); } catch (_) { members = []; } }
      if (!Array.isArray(members)) members = [];
      if (String(group.creador || '').toLowerCase() === email || members.some(x => String(x || '').toLowerCase() === email)) {
        allowedGroupChatKeys.add('g:' + String(group.$id || group.id || ''));
      }
    }
  }
  const canAccessChatKey = key => {
    const value = String(key || '');
    if (!value) return false;
    if (value.startsWith('g:')) return allowedGroupChatKeys.has(value);
    return value.split('|').map(x => x.toLowerCase()).includes(email);
  };
  // Una invitación pendiente permite al destinatario consultar ese grupo y unirse,
  // pero no modificar su nombre, permisos ni otros integrantes.
  let invitedGroupIds = new Set();
  if (name === 'grupos' && (op === 'select' || op === 'update')) {
    const invitations = await listAllDocuments(db, T.solicitudes, [
      Query.equal('para', email), Query.equal('tipo', 'grupo'),
      Query.equal('estado', 'pendiente'), Query.limit(500)
    ], 500, 0);
    invitedGroupIds = new Set(invitations.map(x => String(x.grupo_id || '')).filter(Boolean));
  }
  const owns = d => {
    if (name === 'actualizaciones' || name === 'config_bot') return true;
    if (name === 'pedidos') return String(d.owner_email||'').toLowerCase() === email;
    if (name === 'conversaciones') return String(d.usuario||'').toLowerCase() === email;
    // La bandeja interna __call__ es solo señalización WebRTC, nunca un chat/contacto visible.
    if (name === 'conversaciones_chat') {
      const key=String(d.llave||'');
      if (key.startsWith('__call__|') || key.startsWith('__push__|')) return false;
      return canAccessChatKey(key);
    }
    if (name === 'presencia') return true;
    if (name === 'perfiles') return String(d.email||'').toLowerCase() === email;
    if (name === 'grupos') {
      let m=d.miembros||[]; if(typeof m==='string'){try{m=JSON.parse(m);}catch(_){m=[];}}
      return String(d.creador||'').toLowerCase()===email ||
        (Array.isArray(m)&&m.map(x=>String(x).toLowerCase()).includes(email)) ||
        invitedGroupIds.has(String(d.$id||d.id||''));
    }
    if (name === 'solicitudes') return [d.de,d.para].some(x=>String(x||'').toLowerCase()===email);
    if (name === 'alertas_bot') return String(d.usuario||'').toLowerCase()===email;
    return false;
  };
  let rows = docs.filter(d => owns(d) && matchesFilters(d, filters));
  if (name === 'presencia' && op !== 'select') {
    data = { ...(data||{}), email };
  }
  if (op === 'select') {
    if (orderBy) rows.sort((a,b)=>{const x=a[orderBy]??'',y=b[orderBy]??'';const c=x<y?-1:x>y?1:0;return descending?-c:c;});
    const resultRows = rows.map(d => {
      const row = { ...d, id:d.$id };
      if (name === 'grupos') {
        for (const field of ['miembros','escritores']) {
          if (typeof row[field] === 'string') {
            try { row[field] = JSON.parse(row[field] || '[]'); } catch (_) { row[field] = []; }
          }
          if (!Array.isArray(row[field])) row[field] = [];
        }
      }
      if (name === 'pedidos') {
        for (const field of ['arreglos','imgs']) {
          if (typeof row[field] === 'string') {
            try { row[field] = JSON.parse(row[field] || '[]'); } catch (_) { row[field] = []; }
          }
          if (!Array.isArray(row[field])) row[field] = [];
        }
      }
      return row;
    });
    return json({ data:resultRows, total:rows.length, count:rows.length });
  }
  if (name === 'conversaciones_chat') {
    const key=String(data.llave||'');
    if (!canAccessChatKey(key)) return json({data:null,error:'Conversación no autorizada.'},403);
    if (Array.isArray(data.mensajes)) data.mensajes=JSON.stringify(data.mensajes);
    if (Array.isArray(data.participantes)) data.participantes=JSON.stringify(data.participantes);
  }
  if (name === 'pedidos') {
    data = { ...(data||{}), owner_email:email };
    // Appwrite guarda estos campos como String; la interfaz trabaja con arrays.
    if (Array.isArray(data.arreglos)) data.arreglos = JSON.stringify(data.arreglos);
    if (Array.isArray(data.imgs)) data.imgs = JSON.stringify(data.imgs);
  }
  if (name === 'conversaciones') data = { ...(data||{}), usuario:email };
  if (name === 'perfiles') data = { ...(data||{}), email };
  if (name === 'presencia') data = { ...(data||{}), email };
  if (name === 'grupos') {
    const listValue = value => {
      if (Array.isArray(value)) return value;
      if (typeof value === 'string') {
        try { const parsed=JSON.parse(value); return Array.isArray(parsed)?parsed:[]; } catch (_) { return []; }
      }
      return [];
    };
    if (op === 'insert' || op === 'upsert') {
      data = { ...(data||{}), creador:email };
      const members = listValue(data.miembros).map(x=>String(x||'').toLowerCase()).filter(Boolean);
      if (!members.includes(email)) members.unshift(email);
      data.miembros = JSON.stringify(members);
      data.escritores = JSON.stringify(listValue(data.escritores));
    } else if (op === 'update') {
      data = { ...(data||{}) };
      if (Object.prototype.hasOwnProperty.call(data,'miembros')) data.miembros = JSON.stringify(listValue(data.miembros));
      if (Object.prototype.hasOwnProperty.call(data,'escritores')) data.escritores = JSON.stringify(listValue(data.escritores));
      delete data.creador;
      delete data.id;
    }
  }
  if (name === 'grupos' && op === 'update') {
    for (const group of rows) {
      let oldMembers=group.miembros||[];
      if (typeof oldMembers==='string') { try { oldMembers=JSON.parse(oldMembers||'[]'); } catch (_) { oldMembers=[]; } }
      if (!Array.isArray(oldMembers)) oldMembers=[];
      const isManager=String(group.creador||'').toLowerCase()===email || oldMembers.some(x=>String(x||'').toLowerCase()===email);
      if (!isManager) {
        const allowedKeys=new Set(['miembros','actualizado_en']);
        const keys=Object.keys(data||{});
        let newMembers=[]; try { newMembers=JSON.parse(data.miembros||'[]'); } catch (_) {}
        const expected=oldMembers.map(x=>String(x||'').toLowerCase());
        if (!invitedGroupIds.has(String(group.$id||group.id||'')) ||
            keys.some(k=>!allowedKeys.has(k)) || !Array.isArray(newMembers) ||
            newMembers.length!==expected.length+1 ||
            expected.some(x=>!newMembers.map(y=>String(y||'').toLowerCase()).includes(x)) ||
            newMembers.map(x=>String(x||'').toLowerCase()).filter(x=>x===email).length!==1) {
          return json({data:null,error:'No tenés permiso para modificar este grupo.'},403);
        }
      }
    }
  }
  // En insert/upsert la solicitud debe incluir al usuario autenticado. En update/delete
  // la autorización se comprueba contra la fila existente (rows), no contra data,
  // porque al responder solo se envían estado y respondido_en.
  if (name === 'solicitudes' && ['insert','upsert'].includes(op) && ![data.de,data.para].some(x=>String(x||'').toLowerCase()===email)) return json({data:null,error:'Solicitud no autorizada.'},403);
  if (name === 'solicitudes' && op === 'update') {
    const estadosPermitidos = new Set(['pendiente','aceptada','rechazada','cancelada']);
    const estado = String(data?.estado || '');
    if (!estadosPermitidos.has(estado)) return json({data:null,error:'Estado de solicitud inválido.'},400);
    data = { estado, respondido_en:String(data?.respondido_en || new Date().toISOString()) };
  }
  if (name === 'alertas_bot' && String(data.usuario||'').toLowerCase()!==email) return json({data:null,error:'Alerta no autorizada.'},403);
  if (op === 'insert') {
    const rowId = id ? String(id) : ID.unique();
    if (id && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/.test(rowId)) return json({data:null,error:'Identificador inválido.'},400);
    const created=await db.createDocument(DB_ID,T[name],rowId,data||{});
    if (name === 'conversaciones_chat') await pushGroupChatMessage(db,String(data.llave||''),[],data.mensajes,email);
    return json({data:{...created,id:created.$id},total:1});
  }
  if (op === 'upsert') {
    const field=String(conflict||'');
    const existing=field?rows.find(d=>d[field]===data[field]):null;
    if(existing){
      const updated=await db.updateDocument(DB_ID,T[name],existing.$id,data||{});
      if (name === 'conversaciones_chat') await pushGroupChatMessage(db,String(data.llave||existing.llave||''),existing.mensajes,data.mensajes,email);
      return json({data:{...updated,id:updated.$id},total:1});
    }
    const rowId = id ? String(id) : ID.unique();
    if (id && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,35}$/.test(rowId)) return json({data:null,error:'Identificador inválido.'},400);
    const created=await db.createDocument(DB_ID,T[name],rowId,data||{});
    if (name === 'conversaciones_chat') await pushGroupChatMessage(db,String(data.llave||''),[],data.mensajes,email);
    return json({data:{...created,id:created.$id},total:1});
  }
  if (op === 'update' || op === 'delete') {
    const targets=rows.filter(d=>!id||d.$id===id), changed=[];
    for(const d of targets){
      if(op==='delete') await db.deleteDocument(DB_ID,T[name],d.$id);
      else {
        changed.push(await db.updateDocument(DB_ID,T[name],d.$id,data||{}));
        if (name === 'conversaciones_chat') await pushGroupChatMessage(db,String(d.llave||data.llave||''),d.mensajes,data.mensajes,email);
      }
    }
    return json({data:changed.map(d=>({...d,id:d.$id})),total:targets.length});
  }
  return json({data:null,error:'Operación no permitida.'},400);
}

const userChatLocks = new Map();
async function userChatAdd({ token='', key='', message={} }) {
  const user=await checkToken(token);
  if(!user) return json({ok:false,error:'Sesión inválida.'},401);
  key=String(key||'');
  const parts=key.split('|');
  if(parts.length!==2 || !parts.map(x=>x.toLowerCase()).includes(user.email.toLowerCase()) || parts.includes('__admin__')===false && parts.some(x=>x.toLowerCase()!==user.email.toLowerCase() && x.indexOf('@')<0)) {
    return json({ok:false,error:'Conversación no autorizada.'},403);
  }
  if(!message || typeof message!=='object' || Array.isArray(message) || String(message.from||'').toLowerCase()!==user.email.toLowerCase()) return json({ok:false,error:'Mensaje inválido.'},400);
  const append=async()=>{
    const db=mkDB();
    const found=await db.listDocuments(DB_ID,T.conversaciones_chat,[Query.equal('llave',key),Query.limit(1)]);
    const existing=found.documents[0]||null;
    let messages=existing?existing.mensajes:[];
    if(typeof messages==='string'){try{messages=JSON.parse(messages||'[]');}catch(_){messages=[];}}
    if(!Array.isArray(messages)) messages=[];
    if(message.id && messages.some(m=>String(m&&m.id||'')===String(message.id))) return json({ok:true,duplicate:true});
    messages.push(message);
    const row={mensajes:JSON.stringify(messages),participantes:JSON.stringify(parts),actualizado_en:new Date().toISOString()};
    if(existing) await db.updateDocument(DB_ID,T.conversaciones_chat,existing.$id,row);
    else await db.createDocument(DB_ID,T.conversaciones_chat,ID.unique(),{llave:key,...row});
    const recipient = parts.find(x => x.toLowerCase() !== user.email.toLowerCase() && x !== '__admin__');
    if (recipient && recipient.includes('@')) {
      await pushDispatch(recipient, { title:user.nombre || user.email, body:String(message.text || (message.type==='audio'?'🎤 Audio':message.type==='image'?'🖼️ Imagen':'Nuevo mensaje')).slice(0,140), url:'/?apli_chat='+encodeURIComponent(user.email), tag:'apli-chat-'+key, kind:'message' });
    } else if (parts.includes('__admin__') && ADMIN_EMAIL && ADMIN_EMAIL !== user.email.toLowerCase()) {
      await pushDispatch(ADMIN_EMAIL, { title:user.nombre || user.email, body:String(message.text || 'Tenés un mensaje nuevo para Soporte.').slice(0,140), url:'/', tag:'apli-admin-inbox-'+user.email, kind:'message' });
    }
    return json({ok:true});
  };
  const prev=userChatLocks.get(key)||Promise.resolve();
  const current=prev.then(append,append);
  userChatLocks.set(key,current.then(()=>undefined,()=>undefined));
  return current;
}

async function adminData({ token='', table='', op='select', data={}, filters=[], limit=500, offset=0, orderBy='', descending=true, id='', conflict='' }) {
  const admin = await requireAdmin(token);
  if (!admin) return json({ data:null, total:0, error:'Sesión de administrador inválida.' }, 401);
  const collection = normalizeTable(table);
  if (!collection) return json({ data:null, total:0, error:'Colección no permitida: ' + String(table) }, 400);
  const db = mkDB();
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
  const queries = buildQueries(filters);
  // Appwrite define mensajes como String: normalizar cualquier array antes de escribir.
  const writeData = { ...(data || {}) };
  if (collection === T.conversaciones_chat) {
    // Ambas columnas son String en Appwrite; el panel las maneja como arrays.
    if (Array.isArray(writeData.mensajes)) writeData.mensajes = JSON.stringify(writeData.mensajes);
    if (Array.isArray(writeData.participantes)) writeData.participantes = JSON.stringify(writeData.participantes);
  }

  if (op === 'select') {
    let docs = await listAllDocuments(db, collection, queries, safeLimit, offset);
    docs = docs.filter(d => matchesFilters(d, filters));
    if (orderBy) docs.sort((a,b) => {
      const av = a[orderBy] ?? '', bv = b[orderBy] ?? '';
      const cmp = av < bv ? -1 : av > bv ? 1 : 0;
      return descending ? -cmp : cmp;
    });
    return json({ data:docs.map(d => ({ ...d, id:d.$id })), total:docs.length, count:docs.length });
  }

  const conflictField = String(conflict || '');
  const conflictValue = conflictField ? writeData[conflictField] : undefined;
  const lookupQueries = op === 'upsert' && conflictField && conflictValue !== undefined
    ? [...queries, Query.equal(conflictField, conflictValue)] : queries;
  const docs = await listAllDocuments(db, collection, lookupQueries, 500);
  const matched = docs.filter(d => matchesFilters(d, filters));
  if (op === 'insert') {
    const created = await db.createDocument(DB_ID, collection, ID.unique(), writeData);
    return json({ data:{ ...created, id:created.$id }, total:1 });
  }
  if (op === 'upsert') {
    const field = conflictField || String(filters[0]?.field || '');
    const value = field ? writeData[field] : undefined;
    const existing = field ? docs.find(d => d[field] === value) : null;
    if (existing) {
      const updated = await db.updateDocument(DB_ID, collection, existing.$id, writeData);
      return json({ data:{ ...updated, id:updated.$id }, total:1 });
    }
    const created = await db.createDocument(DB_ID, collection, ID.unique(), writeData);
    return json({ data:{ ...created, id:created.$id }, total:1 });
  }
  if (op === 'update' || op === 'delete') {
    const targets = id ? docs.filter(d => d.$id === id) : matched;
    const changed = [];
    for (const d of targets) {
      if (op === 'delete') await db.deleteDocument(DB_ID, collection, d.$id);
      else {
        const updated = await db.updateDocument(DB_ID, collection, d.$id, writeData);
        changed.push(updated);
        if (collection === T.pedidos && d.owner_email) {
          await pushDispatch(d.owner_email, { title:'Actualización de pedido', body:'Tu pedido fue actualizado en APLI COP.', url:'/', tag:'apli-order-'+d.$id, kind:'order' });
        }
      }
    }
    return json({ data:changed.map(d => ({ ...d, id:d.$id })), total:targets.length });
  }
  return json({ data:null, total:0, error:'Operación no permitida.' }, 400);
}

// Borrado completo de una cuenta desde el panel. Solo una sesión admin válida puede ejecutarlo.
async function adminUserDelete({ token='', email='', deleteChat=true, deletePedidos=false }) {
  const admin = await requireAdmin(token);
  if (!admin) return json({ error:'Sesión de administrador inválida.' }, 401);
  const targetEmail = String(email || '').trim().toLowerCase();
  if (!targetEmail || !targetEmail.includes('@')) return json({ error:'Correo de usuario inválido.' }, 400);
  if (targetEmail === ADMIN_EMAIL || targetEmail === admin.email) {
    return json({ error:'No se puede borrar la cuenta administradora desde este panel.' }, 403);
  }

  const db = mkDB();
  const userRows = await listAllDocuments(db, T.usuarios, [Query.equal('email', targetEmail)], 10);
  if (!userRows.length) return json({ error:'No se encontró la cuenta en usuarios.' }, 404);

  const profileRows = await listAllDocuments(db, T.perfiles, [Query.equal('email', targetEmail)], 500);
  const presenceRows = await listAllDocuments(db, T.presencia, [Query.equal('email', targetEmail)], 500);
  const chatKey = [ '__admin__', targetEmail ].sort().join('|');
  const chatRows = deleteChat
    ? await listAllDocuments(db, T.conversaciones_chat, [Query.equal('llave', chatKey)], 500)
    : [];
  const orderRows = deletePedidos
    ? await listAllDocuments(db, T.pedidos, [Query.equal('owner_email', targetEmail)], 500)
    : [];

  // Se eliminan primero los datos asociados y la cuenta al final. La foto de perfil
  // forma parte del documento perfiles; al borrar ese documento también se elimina.
  for (const row of profileRows) await db.deleteDocument(DB_ID, T.perfiles, row.$id);
  for (const row of presenceRows) await db.deleteDocument(DB_ID, T.presencia, row.$id);
  for (const row of chatRows) await db.deleteDocument(DB_ID, T.conversaciones_chat, row.$id);
  for (const row of orderRows) await db.deleteDocument(DB_ID, T.pedidos, row.$id);
  for (const row of userRows) await db.deleteDocument(DB_ID, T.usuarios, row.$id);

  return json({
    ok:true,
    email:targetEmail,
    deleted:{
      usuarios:userRows.length,
      perfiles:profileRows.length,
      presencia:presenceRows.length,
      chats:chatRows.length,
      pedidos:orderRows.length
    }
  });
}

// Agrega un mensaje sin reemplazar los mensajes anteriores de la conversación.
const adminChatLocks = new Map();
async function adminChatAdd({ token='', key='', message={} }) {
  const admin = await requireAdmin(token);
  if (!admin) return json({ error:'Sesión de administrador inválida.' }, 401);
  key = String(key || '');
  const parts = key.split('|');
  if (parts.length !== 2 || !parts.includes('__admin__') || !parts[0] || !parts[1]) {
    return json({ error:'Clave de conversación inválida.' }, 400);
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return json({ error:'Mensaje inválido.' }, 400);
  }
  const append = async () => {
    const db = mkDB();
    const found = await db.listDocuments(DB_ID, T.conversaciones_chat, [
      Query.equal('llave', key), Query.limit(1)
    ]);
    const existing = found.documents[0] || null;
    let messages = existing ? existing.mensajes : [];
    if (typeof messages === 'string') {
      try { messages = JSON.parse(messages || '[]'); } catch (_) { messages = []; }
    }
    if (!Array.isArray(messages)) messages = [];
    const messageId = String(message.id || '');
    if (messageId && messages.some(m => String(m && m.id || '') === messageId)) {
      return json({ ok:true, duplicate:true });
    }
    messages.push(message);
    const row = {
      // La columna mensajes es String en Appwrite, no un atributo JSON.
      mensajes: JSON.stringify(messages),
      participantes: JSON.stringify(parts),
      actualizado_en: new Date().toISOString()
    };
    if (existing) await db.updateDocument(DB_ID, T.conversaciones_chat, existing.$id, row);
    else await db.createDocument(DB_ID, T.conversaciones_chat, ID.unique(), { llave:key, ...row });
    const recipient = parts.find(x => x.toLowerCase() !== admin.email.toLowerCase() && x !== '__admin__');
    if (recipient && recipient.includes('@')) {
      await pushDispatch(recipient, { title:'APLI COP Soporte', body:String(message.text || 'Tenés un mensaje nuevo de soporte.').slice(0,140), url:'/', tag:'apli-admin-chat-'+recipient, kind:'message' });
    }
    return json({ ok:true });
  };
  const previous = adminChatLocks.get(key) || Promise.resolve();
  const current = previous.then(append, append);
  adminChatLocks.set(key, current.then(() => undefined, () => undefined));
  return current;
}

// ═══════════════════════════════════════════════
//  TRÁMITES
// ═══════════════════════════════════════════════
async function tramiteAuth({ token='' }) {
  const u = await checkToken(token);
  if (!u) return json({ ok:false, error:'Sesión inválida' }, 401);
  return json({ ok:true, email:u.email, nombre:u.nombre });
}

// Convierte un access_token OAuth válido, emitido específicamente para Trámites,
// en una sesión JWT de APLI COP. El client_secret nunca se expone en el navegador.
const TRAMITE_OAUTH_CLIENT_ID = 'apli_8db1991c06e0fb2ba389';
async function tramiteOAuthSession({ access_token='' }) {
  access_token = String(access_token || '').trim();
  if (!access_token || !access_token.startsWith('aplit_')) {
    return json({ ok:false, error:'Token OAuth inválido.' }, 401);
  }
  const db = mkDB();
  const tokenRows = await db.listDocuments(DB_ID, T.oauth_tokens, [
    Query.equal('token_hash', await sha256hex(access_token)), Query.limit(1)
  ]);
  const oauth = tokenRows.documents?.[0];
  if (!oauth || oauth.revocado || !oauth.expira || new Date(oauth.expira).getTime() <= Date.now()) {
    return json({ ok:false, error:'El acceso OAuth venció o fue revocado.' }, 401);
  }
  const apps = await db.listDocuments(DB_ID, T.oauth_apps, [
    Query.equal('client_id', TRAMITE_OAUTH_CLIENT_ID), Query.limit(1)
  ]);
  const app = apps.documents?.[0];
  if (!app || oauth.app_id !== app.$id) {
    return json({ ok:false, error:'El token no pertenece a la aplicación Trámites.' }, 403);
  }
  const email = String(oauth.user_email || '').trim().toLowerCase();
  if (!email) return json({ ok:false, error:'El token no identifica un usuario.' }, 401);
  const sessionToken = await sign({
    email,
    nombre: String(oauth.user_name || ''),
    tramite_oauth: true,
    exp: Math.floor(Date.now()/1000) + 30*86400
  });
  return json({ ok:true, token:sessionToken, email, nombre:String(oauth.user_name || '') });
}


// ═══════════════════════════════════════════════
// BILLETERA APLI COP — transferencias bancarias con aprobación manual.
// El saldo solo se acredita desde walletAdminResolver, con sesión admin.
// pagos_tarjetas usa las columnas ya definidas para registrar cada solicitud.
// ═══════════════════════════════════════════════
async function walletGetOrCreate(db,email) {
  const normalizedEmail=String(email||'').trim().toLowerCase();
  const walletId='wallet_'+(await sha256hex(normalizedEmail)).slice(0,24);
  try {
    return await db.getDocument(DB_ID,T.billeteras,walletId);
  } catch (error) {
    if (error?.code !== 404 && error?.status !== 404) throw error;
    const now=new Date().toISOString();
    return await db.createDocument(DB_ID,T.billeteras,walletId,{
      usuario_email:normalizedEmail,
      saldo_centavos:0,
      moneda:'ARS',
      bloqueada:false,
      creado_en:now,
      actualizado_en:now
    });
  }
}

// Billetera APLI COP: todos los importes se guardan como centavos enteros.
async function walletInfo({ token='' }) {
  const user=await checkToken(token);
  if(!user) return json({ error:'Sesión inválida.' },401);
  const db=mkDB();
  const wallet=await walletGetOrCreate(db,user.email);
  return json({
    bank:{ nombre:BANK_NAME, alias:BANK_ALIAS, cbu:BANK_CBU, titular:BANK_HOLDER, cuit:BANK_CUIT },
    configurado:!!(BANK_ALIAS||BANK_CBU),
    saldo:Number(wallet.saldo_centavos||0)/100,
    moneda:wallet.moneda||'ARS',
    bloqueada:wallet.bloqueada===true
  });
}

async function walletHistorial({ token='' }) {
  const user=await checkToken(token);
  if(!user) return json({ error:'Sesión inválida.' },401);
  const db=mkDB();
  const email=user.email.toLowerCase();
  const [payments,movements]=await Promise.all([
    db.listDocuments(DB_ID,T.pagos,[Query.limit(500)]),
    db.listDocuments(DB_ID,T.movimientos,[Query.limit(500)])
  ]);
  const rows=[];
  for(const p of (payments.documents||[])) {
    if(String(p.usuario_email||'').toLowerCase()!==email || p.estado==='acreditado') continue;
    rows.push({
      id:p.$id,
      tipo:'carga',
      monto:Number(p.monto_centavos||0)/100,
      moneda:'ARS',
      estado:p.estado||'pendiente',
      descripcion:p.descripcion||'Solicitud de carga por transferencia',
      referencia:p.referencia||'',
      creado_en:p.creado_en||''
    });
  }
  for(const m of (movements.documents||[])) {
    if(String(m.usuario_email||'').toLowerCase()!==email) continue;
    rows.push({
      ...m,
      id:m.$id,
      monto:Number(m.monto_centavos||0)/100,
      moneda:'ARS',
      referencia:m.referencia||''
    });
  }
  rows.sort((a,b)=>String(b.creado_en||'').localeCompare(String(a.creado_en||'')));
  return json({ data:rows });
}

async function walletSolicitarCarga({ token='', monto=0, referencia='' }) {
  const user=await checkToken(token);
  if(!user) return json({ error:'Sesión inválida.' },401);
  const amountCentavos=Math.round(Number(monto)*100);
  if(!Number.isSafeInteger(amountCentavos)||amountCentavos<10000||amountCentavos>50000000) {
    return json({ error:'Ingresá un importe entre $100 y $500.000.' },400);
  }
  const transferRef=String(referencia||'').trim().slice(0,128);
  if(transferRef.length<4) return json({ error:'Ingresá el número o referencia de la transferencia.' },400);

  const db=mkDB();
  const wallet=await walletGetOrCreate(db,user.email);
  if(wallet.bloqueada===true) return json({ error:'Tu billetera está bloqueada. Contactá al administrador.' },403);

  const all=await db.listDocuments(DB_ID,T.pagos,[Query.limit(500)]);
  const duplicate=(all.documents||[]).some(row=>
    String(row.usuario_email||'').toLowerCase()===user.email.toLowerCase() &&
    String(row.referencia||'').trim()===transferRef &&
    row.estado!=='rechazado'
  );
  if(duplicate) return json({ error:'Ya existe una solicitud con esa referencia de transferencia.' },409);

  const now=new Date().toISOString();
  const created=await db.createDocument(DB_ID,T.pagos,ID.unique(),{
    usuario_email:user.email.toLowerCase(),
    monto_centavos:amountCentavos,
    metodo:'transferencia',
    referencia:transferRef,
    estado:'pendiente',
    descripcion:'Solicitud de carga de saldo por transferencia bancaria',
    creado_en:now,
    actualizado_en:now
  });
  return json({
    ok:true,
    id:created.$id,
    estado:'pendiente',
    mensaje:'Solicitud enviada. El saldo se acreditará en tu billetera cuando el administrador confirme la transferencia.'
  });
}

async function walletAdminListar({ token='' }) {
  const admin=await requireAdmin(token);
  if(!admin) return json({ error:'Acceso de administrador requerido.' },403);
  const db=mkDB();
  const result=await db.listDocuments(DB_ID,T.pagos,[Query.limit(500)]);
  const rows=(result.documents||[])
    .filter(row=>row.estado==='pendiente')
    .map(row=>({
      ...row,
      id:row.$id,
      owner_email:row.usuario_email||'',
      payment_id:row.referencia||'',
      monto:Number(row.monto_centavos||0)/100,
      moneda:'ARS'
    }));
  rows.sort((a,b)=>String(a.creado_en||'').localeCompare(String(b.creado_en||'')));
  return json({ data:rows });
}

async function walletAdminResolver({ token='', solicitud_id='', decision='' }) {
  const admin=await requireAdmin(token);
  if(!admin) return json({ error:'Acceso de administrador requerido.' },403);
  const id=String(solicitud_id||'').trim();
  if(!id||!['aprobar','rechazar'].includes(String(decision))) {
    return json({ error:'Solicitud o decisión inválida.' },400);
  }
  const db=mkDB();
  let payment;
  try { payment=await db.getDocument(DB_ID,T.pagos,id); }
  catch (_) { return json({ error:'No encontramos la solicitud.' },404); }
  if(!payment||payment.estado!=='pendiente') {
    return json({ error:'La solicitud ya fue procesada o no está pendiente.' },409);
  }

  if(decision==='rechazar') {
    await db.updateDocument(DB_ID,T.pagos,id,{
      estado:'rechazado',
      actualizado_en:new Date().toISOString()
    });
    return json({ ok:true,estado:'rechazado',mensaje:'Solicitud rechazada.' });
  }

  const movementId='mov_'+(await sha256hex(id)).slice(0,24);
  let movement;
  try {
    movement=await db.getDocument(DB_ID,T.movimientos,movementId);
    if(movement.estado==='acreditado') {
      await db.updateDocument(DB_ID,T.pagos,id,{
        estado:'acreditado',
        actualizado_en:movement.acreditado_en||new Date().toISOString()
      });
      return json({ ok:true,estado:'acreditado',repetido:true,mensaje:'Esta solicitud ya fue acreditada.' });
    }
    return json({ error:'La solicitud ya está en proceso de acreditación. Revisá el saldo antes de repetir.' },409);
  } catch(error) {
    if(error?.code!==404 && error?.status!==404) {
      return json({ error:'No se pudo verificar el movimiento existente.' },500);
    }
  }

  await db.updateDocument(DB_ID,T.pagos,id,{
    estado:'acreditando',
    actualizado_en:new Date().toISOString()
  });

  try {
    const wallet=await walletGetOrCreate(db,payment.usuario_email);
    if(wallet.bloqueada===true) throw new Error('La billetera está bloqueada.');
    const amountCentavos=Number(payment.monto_centavos);
    if(!Number.isSafeInteger(amountCentavos)||amountCentavos<=0) throw new Error('Importe inválido.');
    const now=new Date().toISOString();

    await db.createDocument(DB_ID,T.movimientos,movementId,{
      usuario_email:payment.usuario_email,
      tipo:'carga',
      monto_centavos:amountCentavos,
      descripcion:'Carga de saldo por transferencia bancaria',
      referencia:String(payment.referencia||''),
      creado_en:now,
      estado:'acreditando'
    });

    const walletId='wallet_'+(await sha256hex(String(payment.usuario_email).toLowerCase())).slice(0,24);
    const updated=await db.updateDocument(DB_ID,T.billeteras,walletId,{
      saldo_centavos:Number(wallet.saldo_centavos||0)+amountCentavos,
      actualizado_en:now
    });

    await db.updateDocument(DB_ID,T.movimientos,movementId,{estado:'acreditado'});
    await db.updateDocument(DB_ID,T.pagos,id,{
      estado:'acreditado',
      actualizado_en:now
    });

    return json({
      ok:true,
      estado:'acreditado',
      saldo:Number(updated.saldo_centavos||0)/100,
      mensaje:'Transferencia aprobada y saldo acreditado en la billetera.'
    });
  } catch(error) {
    console.error('Error acreditando billetera:',error?.message||error);
    return json({
      error:'No se pudo completar la acreditación. Revisá la billetera y el movimiento antes de volver a aprobar.'
    },500);
  }
}

async function tramiteData({ token='', op='select', table='tramites', data={}, filters=[], id='', limit=200, orderBy='', descending=true }) {
  const u = await checkToken(token);
  if (!u) return json({ data:null, error:'No autorizado' }, 401);

  // Usuarios es de solo lectura. Las tarjetas tienen reglas propias y siempre
  // quedan vinculadas al correo validado por el token, nunca al enviado por el navegador.
  const isUsersTable = table === 'usuarios';
  const isCardsTable = table === 'tarjetas';
  const isPedidosTable = table === 'pedidos';
  const collection = isUsersTable ? 'usuarios'
    : (isCardsTable ? T.tarjetas
    : (isPedidosTable ? T.pedidos
    : ((table === 'tramites' || table === 'tramite_mensajes') ? table : '')));
  if (!collection) return json({ data:null, error:'Colección no permitida' }, 400);
  if (isUsersTable && op !== 'select') return json({ data:null, error:'La tabla usuarios es de solo lectura desde Trámites.' }, 403);

  const db = mkDB();
  const safeFilters = Array.isArray(filters) ? filters : [];

  // Los mensajes pertenecen al trámite, no tienen una columna "email".
  // Autorizar siempre mediante email_usuario del trámite relacionado.
  if (table === 'tramite_mensajes') {
    const admin = await requireAdmin(token);
    const tramiteFilter = safeFilters.find(f => f && f.field === 'tramite_id' && f.op === 'equal');
    const tramiteId = String(id || data?.tramite_id || tramiteFilter?.value || '');
    if (!tramiteId) return json({data:null,error:'Falta el trámite del chat.'},400);

    let tramite;
    try {
      tramite = await db.getDocument(DB_ID, 'tramites', tramiteId);
    } catch (_) {
      return json({data:null,error:'Trámite no encontrado.'},404);
    }
    const ownerEmail = String(tramite.email_usuario || '').toLowerCase();
    const actorEmail = String((admin && admin.email) || u.email || '').toLowerCase();
    if (!admin && ownerEmail !== actorEmail) {
      return json({data:null,error:'No tenés permiso para acceder a este chat.'},403);
    }

    if (op === 'select') {
      const docs = await listAllDocuments(db, 'tramite_mensajes', [
        Query.equal('tramite_id', tramiteId),
        Query.limit(Math.max(1,Math.min(500,Number(limit)||200)))
      ], Math.max(1,Math.min(500,Number(limit)||200)));
      const rows = docs.map(d => ({...d,id:d.$id}));
      if (orderBy) rows.sort((a,b) => {
        const x=a[orderBy]??'', y=b[orderBy]??'', c=x<y?-1:x>y?1:0;
        return descending ? -c : c;
      });
      return json({data:rows,total:rows.length});
    }

    if (op === 'insert') {
      const mensaje = String(data?.mensaje || '').trim();
      if (!mensaje) return json({data:null,error:'El mensaje está vacío.'},400);
      const row = {
        tramite_id: tramiteId,
        email_remitente: actorEmail,
        mensaje,
        leido: false
      };
      const created = await db.createDocument(DB_ID,'tramite_mensajes',ID.unique(),row);
      return json({data:{...created,id:created.$id},total:1});
    }

    if (op === 'update') {
      if (typeof data?.leido !== 'boolean') {
        return json({data:null,error:'Actualización no permitida en el chat.'},400);
      }
      const docs = await listAllDocuments(db,'tramite_mensajes',[
        Query.equal('tramite_id',tramiteId),Query.limit(500)
      ],500);
      const changed = [];
      for (const doc of docs) {
        changed.push(await db.updateDocument(DB_ID,'tramite_mensajes',doc.$id,{leido:data.leido}));
      }
      return json({data:changed.map(d=>({...d,id:d.$id})),total:changed.length});
    }
    return json({data:null,error:'Operación no permitida para mensajes.'},403);
  }

  if (isCardsTable) {
    if (op === 'update') {
      const admin = await requireAdmin(token);
      if (!admin) return json({ data:null, error:'Solo un administrador puede modificar el saldo.' }, 403);
      const saldo = Number(data?.saldo);
      if (!id || !Number.isFinite(saldo) || saldo < 0) {
        return json({ data:null, error:'Indicá una tarjeta y un saldo válido.' }, 400);
      }
      const target = await db.getDocument(DB_ID, T.tarjetas, id);
      const updated = await db.updateDocument(DB_ID, T.tarjetas, id, { saldo });
      return json({ data:{ ...updated, id:updated.$id }, total:1 });
    }
    if (!['select','insert','delete'].includes(op)) {
      return json({ data:null, error:'Operación no permitida para tarjetas.' }, 403);
    }

    const ownQueries = [Query.equal('owner_email', u.email), ...buildQueries(safeFilters)];
    const docs = await listAllDocuments(db, T.tarjetas, ownQueries, 500);
    const own = docs.filter(d =>
      String(d.owner_email || '').toLowerCase() === u.email.toLowerCase() &&
      matchesFilters(d, safeFilters)
    );

    if (op === 'select') {
      let rows = own.map(d => ({ ...d, id:d.$id }));
      if (orderBy) {
        rows.sort((a,b) => {
          const x=a[orderBy] ?? '', y=b[orderBy] ?? '';
          const c=x<y?-1:x>y?1:0;
          return descending ? -c : c;
        });
      }
      const take = Math.max(1, Math.min(500, Number(limit) || 200));
      return json({ data:rows.slice(0,take), total:rows.length });
    }

    if (op === 'insert') {
      const userRow = await adminUserByEmail(u.email);
      let profile = null;
      try {
        const found = await db.listDocuments(DB_ID, T.perfiles, [
          Query.equal('email', u.email), Query.limit(1)
        ]);
        profile = found.documents?.[0] || null;
      } catch (_) {}

      const rawPlan = String(
        userRow?.plan || userRow?.plan_actual ||
        profile?.plan || profile?.plan_actual || 'Free'
      ).trim().toLowerCase();
      const plans = { free:{name:'Free',limit:1}, pro:{name:'Pro',limit:3}, max:{name:'Max',limit:4}, ultra:{name:'Ultra',limit:7} };
      const plan = plans[rawPlan] || plans.free;
      if (own.length >= plan.limit) {
        return json({ data:null, error:'Alcanzaste el límite de tarjetas de tu plan ('+plan.name+').' }, 409);
      }

      const nombre = String(data?.nombre || '').trim().slice(0,60);
      if (!nombre) return json({ data:null, error:'Escribí un nombre para la tarjeta.' }, 400);

      const ahora = new Date();
      const vence = new Date(ahora);
      vence.setMonth(vence.getMonth() + 18);
      const row = {
        owner_email:u.email,
        nombre,
        clave:'APLI-' + rand(12).toUpperCase(),
        plan:plan.name,
        creado_en:ahora.toISOString(),
        vence_en:vence.toISOString(),
        estado:'activa',
        saldo:0
      };
      const created = await db.createDocument(DB_ID, T.tarjetas, ID.unique(), row);
      return json({ data:{ ...created, id:created.$id }, total:1 });
    }

    // La eliminación solo puede afectar una fila que pertenezca al usuario.
    if (!id) return json({ data:null, error:'Falta el identificador de la tarjeta.' }, 400);
    const target = own.find(d => d.$id === id);
    if (!target) return json({ data:null, error:'Tarjeta no encontrada o no autorizada.' }, 404);
    await db.deleteDocument(DB_ID, T.tarjetas, target.$id);
    return json({ data:[], total:1 });
  }

  if (isPedidosTable && op !== 'select') {
    return json({ data:null, error:'Los pedidos son de solo lectura desde Reclamar.' }, 403);
  }
  const isTramitesTable = table === 'tramites';
  const adminSession = isTramitesTable ? await requireAdmin(token) : null;
  const queries = isUsersTable
    ? [Query.equal('email', u.email), Query.limit(1)]
    : (isPedidosTable || isCardsTable
      ? [Query.equal('owner_email', u.email), ...buildQueries(safeFilters)]
      : (isTramitesTable
        ? [...(adminSession ? [] : [Query.equal('email_usuario', u.email)]), ...buildQueries(safeFilters)]
        : buildQueries(safeFilters)));
  const docs = await listAllDocuments(db, collection, queries, 200);
  const own = docs.filter(d => {
    const owner = isUsersTable
      ? String(d.email || '').toLowerCase()
      : String(d.owner_email || d.email_usuario || d.email || d.usuario || '').toLowerCase();
    return (isTramitesTable && adminSession ? true : owner === u.email) &&
      (isUsersTable || matchesFilters(d, safeFilters));
  });
  if (op === 'select') {
    const rows = isUsersTable
      ? own.map(d => ({ email:d.email, nombre:d.nombre || '', id:d.$id, plan:d.plan || d.plan_actual || 'Free', plan_actual:d.plan_actual || d.plan || 'Free' }))
      : own.map(d => ({ ...d, id:d.$id }));
    return json({ data:rows, total:rows.length });
  }
  if (op === 'insert') {
    const row = { ...(data || {}) };
    if (collection === 'tramites') {
      // La tabla tramites usa email_usuario como columna obligatoria de propietario.
      // No agregar owner_email: no forma parte del esquema de esta tabla.
      row.email_usuario = u.email;
      delete row.owner_email;
    } else {
      row.email = u.email;
    }
    const created = await db.createDocument(DB_ID, collection, ID.unique(), row);
    return json({ data:{ ...created, id:created.$id } });
  }
  if (op === 'update' || op === 'delete') {
    const targets = id ? own.filter(d => d.$id === id) : own;
    const changed = [];
    for (const d of targets) {
      if (op === 'delete') await db.deleteDocument(DB_ID, collection, d.$id);
      else changed.push(await db.updateDocument(DB_ID, collection, d.$id, data || {}));
    }
    return json({ data:changed.map(d => ({ ...d, id:d.$id })), total:targets.length });
  }
  return json({ error:'Operación no permitida' }, 400);
}


//  AUTH
// ═══════════════════════════════════════════════
async function authRegister({ email='', password='', nombre='' }) {
  email = email.trim().toLowerCase();
  if (!email || !password || !nombre) return json({ ok:false, error:'Faltan datos' }, 400);
  if (password.length < 6) return json({ ok:false, error:'La contraseña necesita al menos 6 caracteres' }, 400);
  const db = mkDB();
  // verificar que no existe
  try {
    const ex = await db.listDocuments(DB_ID, T.usuarios, [Query.equal('email', email), Query.limit(1)]);
    if (ex.total > 0) return json({ ok:false, error:'Ese Gmail ya está registrado' });
  } catch(_) {}
  const hash = await sha256hex(password + 'apli');
  const doc = { email, nombre: nombre.trim(), password_hash: hash, creado_en: new Date().toISOString() };
  await db.createDocument(DB_ID, T.usuarios, ID.unique(), doc);
  const token = await sign({ email, nombre: nombre.trim(), exp: Math.floor(Date.now()/1000) + 86400*30 });
  return json({ ok:true, token, email, nombre: nombre.trim() });
}

async function authLogin({ email='', password='' }) {
  email = email.trim().toLowerCase();
  if (!email || !password) return json({ ok:false, error:'Faltan datos' }, 400);
  const db = mkDB();
  const r = await db.listDocuments(DB_ID, T.usuarios, [Query.equal('email', email), Query.limit(1)]);
  if (!r.total) return json({ ok:false, error:'Gmail o contraseña incorrectos' }, 401);
  const u = r.documents[0];
  const hash = await sha256hex(password + 'apli');
  if (u.password_hash !== hash) return json({ ok:false, error:'Gmail o contraseña incorrectos' }, 401);
  const token = await sign({ email, nombre: u.nombre || '', exp: Math.floor(Date.now()/1000) + 86400*30 });
  return json({ ok:true, token, email, nombre: u.nombre || '' });
}

async function authMe({ token='' }) {
  const u = await checkToken(token);
  if (!u) return json({ ok:false, error:'Sesión inválida' }, 401);
  return json({ ok:true, ...u });
}

async function authNombres({ token='', emails=[] }) {
  const u = await checkToken(token);
  if (!u) return json({ ok:false }, 401);
  if (!emails.length) return json({ ok:true, usuarios:[] });
  const db = mkDB();
  const r = await db.listDocuments(DB_ID, T.usuarios, [Query.equal('email', emails.slice(0,100)), Query.limit(100)]);
  return json({ ok:true, usuarios: r.documents.map(d=>({ email:d.email, nombre:d.nombre })) });
}

// ═══════════════════════════════════════════════
//  CONVERSACIONES DEL BOT
// ═══════════════════════════════════════════════
async function convCreate({ token='' }) {
  const u = await checkToken(token);
  if (!u) return json({ error:'No autorizado' }, 401);
  const db = mkDB();
  const doc = await db.createDocument(DB_ID, T.conversaciones, ID.unique(), { usuario: u.email, titulo:'Nueva conversación', mensajes:'[]', creado_en:new Date().toISOString(), actualizado_en:new Date().toISOString() });
  return json({ data:{ id: doc.$id } });
}

async function convList({ token='' }) {
  const u = await checkToken(token);
  if (!u) return json({ data:[] });
  const db = mkDB();
  const r = await db.listDocuments(DB_ID, T.conversaciones, [Query.equal('usuario', u.email), Query.orderDesc('actualizado_en'), Query.limit(50)]);
  return json({ data: r.documents.map(d=>({ id:d.$id, title:d.titulo, updated_at:d.actualizado_en })) });
}

async function convMessages({ token='', convId='' }) {
  const u = await checkToken(token);
  if (!u) return json({ data:[] });
  const db = mkDB();
  try {
    const doc = await db.getDocument(DB_ID, T.conversaciones, convId);
    if (doc.usuario !== u.email) return json({ data:[] });
    return json({ data: JSON.parse(doc.mensajes || '[]') });
  } catch(_) { return json({ data:[] }); }
}

async function convAddMessage({ token='', convId='', role='', content='' }) {
  const u = await checkToken(token);
  if (!u) return json({ error:'No autorizado' }, 401);
  const db = mkDB();
  const doc = await db.getDocument(DB_ID, T.conversaciones, convId);
  if (doc.usuario !== u.email) return json({ error:'No autorizado' }, 403);
  const msgs = JSON.parse(doc.mensajes || '[]');
  msgs.push({ role, content, ts: Date.now() });
  await db.updateDocument(DB_ID, T.conversaciones, convId, { mensajes: JSON.stringify(msgs), actualizado_en: new Date().toISOString() });
  return json({});
}

async function convSetTitle({ token='', convId='', title='' }) {
  const u = await checkToken(token);
  if (!u) return json({ error:'No autorizado' }, 401);
  const db = mkDB();
  const doc = await db.getDocument(DB_ID, T.conversaciones, convId);
  if (doc.usuario !== u.email) return json({ error:'No autorizado' }, 403);
  await db.updateDocument(DB_ID, T.conversaciones, convId, { titulo: String(title).slice(0,60), actualizado_en: new Date().toISOString() });
  return json({});
}

// ═══════════════════════════════════════════════
//  GROQ CHAT
// ═══════════════════════════════════════════════
// Evita superar el TPM de Groq cuando el usuario adjunta HTML,
// documentos o historiales extensos. Los data URI (imágenes/base64)
// no aportan contexto útil para analizar el código y se eliminan.
function limitarTextoIA(value, maxChars, conservarExtremos=false) {
  let s = String(value ?? '');
  s = s.replace(/data:[^;,]+;base64,[A-Za-z0-9+/=\s]+/gi, '[imagen/base64 omitida]');
  s = s.replace(/\r/g, '');
  if (s.length <= maxChars) return s;
  if (conservarExtremos) {
    const mitad = Math.floor((maxChars - 100) / 2);
    return s.slice(0, mitad) + '\n\n[CONTENIDO INTERMEDIO OMITIDO POR LÍMITE DE CONTEXTO]\n\n' + s.slice(-mitad);
  }
  return s.slice(0, maxChars) + '\n[CONTENIDO RESTANTE OMITIDO POR LÍMITE DE CONTEXTO]';
}

async function groqChat({ messages=[], model='', system='' }) {
  if (!GROQ_KEY) return json({ error:'Sin GROQ_API_KEY' }, 500);
  if (!Array.isArray(messages)) return json({ error:'Formato de mensajes inválido.' }, 400);

  // Presupuesto conservador: ~5.000 tokens de entrada como máximo estimado.
  // Se conserva el mensaje más reciente y una porción breve del historial.
  const cleanSystem = limitarTextoIA(system, 5000, true);
  const cleanMessages = messages.slice(-8).map((m, i, arr) => {
    const isLatest = i === arr.length - 1;
    return {
      ...m,
      content: typeof m.content === 'string'
        ? limitarTextoIA(m.content, isLatest ? 14000 : 1200, isLatest)
        : limitarTextoIA(JSON.stringify(m.content ?? ''), isLatest ? 14000 : 1200, isLatest)
    };
  });
  let budget = 20000;
  const msgs = [];
  if (cleanSystem) {
    const content = limitarTextoIA(cleanSystem, Math.min(5000, budget));
    msgs.push({ role:'system', content });
    budget -= content.length;
  }
  for (let i = 0; i < cleanMessages.length; i++) {
    if (budget <= 0) break;
    const m = cleanMessages[i];
    const content = limitarTextoIA(m.content, Math.min(m.content.length, budget), i === cleanMessages.length - 1);
    if (content) msgs.push({ role:m.role || 'user', content });
    budget -= content.length;
  }

  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method:'POST',
    headers:{ 'Content-Type':'application/json', Authorization:'Bearer '+GROQ_KEY },
    body: JSON.stringify({ model: model || 'llama-3.3-70b-versatile', messages: msgs, max_tokens:768 })
  });
  const d = await r.json();
  if (!r.ok && (r.status === 413 || /request too large|tokens per minute|TPM/i.test(JSON.stringify(d)))) {
    return json({ error:'El archivo o historial supera el límite temporal de Groq. Se redujo el contexto automáticamente; probá enviar una pregunta más específica.' }, 429);
  }
  return json(d, r.status);
}

// ═══════════════════════════════════════════════
//  reCAPTCHA
// ═══════════════════════════════════════════════
async function rcVerify({ token='' }) {
  if (!RC_SECRET) return json({ ok:true });   // si no hay clave configurada, no se traba a nadie
  if (!token) return json({ ok:false, error:'sin_token' }, 400);
  const body = new URLSearchParams({ secret: RC_SECRET, response: token });
  const r = await fetch('https://www.google.com/recaptcha/api/siteverify', { method:'POST', body });
  const g = await r.json().catch(()=>({}));
  if (!g.success) return json({ ok:false, error:(g['error-codes']||['invalido']).join(',') });
  return json({ ok:true });
}

// ═══════════════════════════════════════════════
//  OAUTH
// ═══════════════════════════════════════════════
async function oaUserDe(token) { return await checkToken(token); }
function urlOk(u) { try { const x=new URL(u); return x.protocol==='https:'||(x.protocol==='http:'&&['localhost','127.0.0.1'].includes(x.hostname)); } catch(_){return false;} }
function colorOk(c) { return /^#[0-9a-fA-F]{6}$/.test(c); }
function logoOk(l) { return !l||(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(l)&&l.length<=60000); }
function pubApp(a) { return { nombre:a.nombre, logo:a.logo||'', badge_color:a.badge_color||'#000000', homepage:a.homepage, descripcion:a.descripcion||'' }; }
function resolveRedirect(uris, pedido) { const l=Array.isArray(uris)?uris:[]; return pedido?(l.includes(pedido)?pedido:''):(l[0]||''); }
function withParams(base, p) { const u=new URL(base); for(const[k,v] of Object.entries(p)) if(v!=='') u.searchParams.set(k,v); return u.toString(); }
function oaErr(error,desc,status=400){return json({error,error_description:desc},status);}

async function oaAppList({ token='' }) {
  const u = await oaUserDe(token); if(!u) return json({error:'No autorizado'},401);
  const db=mkDB(), r=await db.listDocuments(DB_ID,T.oauth_apps,[Query.equal('owner',u.email),Query.limit(10)]);
  const out=[];
  for(const a of r.documents){
    const ss=await db.listDocuments(DB_ID,T.oauth_secrets,[Query.equal('app_id',a.$id)]);
    const tk=await db.listDocuments(DB_ID,T.oauth_tokens,[Query.equal('app_id',a.$id),Query.equal('revocado',false),Query.limit(100)]);
    const emails=new Set(tk.documents.map(t=>t.user_email)).size;
    out.push({...a,id:a.$id,secrets:ss.documents.map(s=>({...s,id:s.$id})),usuarios:emails});
  }
  return json({ok:true,apps:out});
}

async function oaAppSave({ token='',id='',nombre='',homepage='',descripcion='',logo='',badge_color='#000000',redirect_uris=[] }) {
  const u=await oaUserDe(token);if(!u)return json({error:'No autorizado'},401);
  nombre=String(nombre||'').trim().slice(0,40);
  if(nombre.length<2)return json({error:'Poné un nombre (mínimo 2 letras)'},400);
  if(!urlOk(homepage))return json({error:'URL de inicio inválida'},400);
  const uris=redirect_uris.map(s=>String(s).trim()).filter(Boolean);
  if(!uris.length)return json({error:'Agregá al menos una redirect URI'},400);
  if(uris.some(x=>!urlOk(x)))return json({error:'Una redirect URI no es válida'},400);
  if(!colorOk(badge_color))return json({error:'Color inválido'},400);
  if(!logoOk(logo))return json({error:'Logo inválido o muy pesado'},400);
  const db=mkDB(), ahora=new Date().toISOString();
  if(id){
    const a=await db.getDocument(DB_ID,T.oauth_apps,id);
    if(a.owner!==u.email)return json({error:'No encontrada'},404);
    await db.updateDocument(DB_ID,T.oauth_apps,id,{nombre,homepage,descripcion,logo,badge_color,redirect_uris:JSON.stringify(uris),actualizado_en:ahora});
    return json({ok:true,id});
  }
  const c=await db.listDocuments(DB_ID,T.oauth_apps,[Query.equal('owner',u.email),Query.limit(10)]);
  if(c.total>=10)return json({error:'Máximo 10 apps'},400);
  const nid=ID.unique(), client_id='apli_'+rand(10);
  await db.createDocument(DB_ID,T.oauth_apps,nid,{client_id,owner:u.email,nombre,homepage,descripcion,logo,badge_color,redirect_uris:JSON.stringify(uris),creado_en:ahora,actualizado_en:ahora});
  return json({ok:true,id:nid,client_id});
}

async function oaAppDelete({token='',id=''}) {
  const u=await oaUserDe(token);if(!u)return json({error:'No autorizado'},401);
  const db=mkDB(),a=await db.getDocument(DB_ID,T.oauth_apps,id);
  if(a.owner!==u.email)return json({error:'No encontrada'},404);
  for(const col of [T.oauth_tokens,T.oauth_codes,T.oauth_secrets]){
    const r=await db.listDocuments(DB_ID,col,[Query.equal('app_id',id),Query.limit(500)]);
    for(const d of r.documents) await db.deleteDocument(DB_ID,col,d.$id);
  }
  await db.deleteDocument(DB_ID,T.oauth_apps,id);
  return json({ok:true});
}

async function oaSecretNew({token='',id=''}) {
  const u=await oaUserDe(token);if(!u)return json({error:'No autorizado'},401);
  const db=mkDB(),a=await db.getDocument(DB_ID,T.oauth_apps,id);
  if(a.owner!==u.email)return json({error:'No encontrada'},404);
  const c=await db.listDocuments(DB_ID,T.oauth_secrets,[Query.equal('app_id',id),Query.limit(5)]);
  if(c.total>=5)return json({error:'Máximo 5 secrets'},400);
  const secret='apsec_'+rand(24);
  const fila=await db.createDocument(DB_ID,T.oauth_secrets,ID.unique(),{app_id:id,hash:await sha256hex(secret),sufijo:secret.slice(-4),creado_en:new Date().toISOString()});
  return json({ok:true,secret,secreto:{...fila,id:fila.$id}});
}

async function oaSecretDelete({token='',id='',secret_id=''}) {
  const u=await oaUserDe(token);if(!u)return json({error:'No autorizado'},401);
  const db=mkDB(),a=await db.getDocument(DB_ID,T.oauth_apps,id);
  if(a.owner!==u.email)return json({error:'No encontrada'},404);
  const c=await db.listDocuments(DB_ID,T.oauth_secrets,[Query.equal('app_id',id),Query.limit(5)]);
  if(c.total<=1)return json({error:'No podés borrar el único secret'},400);
  await db.deleteDocument(DB_ID,T.oauth_secrets,secret_id);
  return json({ok:true});
}

async function oaTokensRevoke({token='',id=''}) {
  const u=await oaUserDe(token);if(!u)return json({error:'No autorizado'},401);
  const db=mkDB(),a=await db.getDocument(DB_ID,T.oauth_apps,id);
  if(a.owner!==u.email)return json({error:'No encontrada'},404);
  const r=await db.listDocuments(DB_ID,T.oauth_tokens,[Query.equal('app_id',id),Query.limit(500)]);
  for(const t of r.documents) await db.updateDocument(DB_ID,T.oauth_tokens,t.$id,{revocado:true});
  const r2=await db.listDocuments(DB_ID,T.oauth_codes,[Query.equal('app_id',id),Query.limit(500)]);
  for(const c of r2.documents) await db.deleteDocument(DB_ID,T.oauth_codes,c.$id);
  return json({ok:true});
}

async function oaAuthorizeInfo({token='',client_id='',redirect_uri=''}) {
  const u=await oaUserDe(token);if(!u)return json({error:'No autorizado'},401);
  const db=mkDB(),r=await db.listDocuments(DB_ID,T.oauth_apps,[Query.equal('client_id',client_id),Query.limit(1)]);
  if(!r.total)return json({error:'App no registrada'},404);
  const a=r.documents[0];
  const uris=JSON.parse(a.redirect_uris||'[]');
  const red=resolveRedirect(uris,redirect_uri);
  if(!red)return json({error:'redirect_uri no coincide'},400);
  return json({ok:true,app:pubApp(a),redirect_host:new URL(red).host,usuario:u});
}

async function oaAuthorizeGrant({token='',client_id='',redirect_uri='',state='',code_challenge='',code_challenge_method=''}) {
  const u=await oaUserDe(token);if(!u)return json({error:'No autorizado'},401);
  const db=mkDB(),r=await db.listDocuments(DB_ID,T.oauth_apps,[Query.equal('client_id',client_id),Query.limit(1)]);
  if(!r.total)return json({error:'App no registrada'},404);
  const a=r.documents[0],uris=JSON.parse(a.redirect_uris||'[]');
  const red=resolveRedirect(uris,redirect_uri);if(!red)return json({error:'redirect_uri no coincide'},400);
  if(code_challenge&&(String(code_challenge_method||'S256')!=='S256'||!/^[A-Za-z0-9_-]{43,128}$/.test(code_challenge)))return json({error:'PKCE inválido'},400);
  const code=rand(32);
  await db.createDocument(DB_ID,T.oauth_codes,ID.unique(),{code_hash:await sha256hex(code),app_id:a.$id,user_email:u.email,user_name:u.nombre,redirect_uri:red,code_challenge:code_challenge||'',expira:new Date(Date.now()+5*60*1000).toISOString(),usado:false});
  return json({ok:true,redirect:withParams(red,{code,state:String(state||'').slice(0,500)})});
}

async function oaAuthorizeDeny({token='',client_id='',redirect_uri='',state=''}) {
  const db=mkDB(),r=await db.listDocuments(DB_ID,T.oauth_apps,[Query.equal('client_id',client_id),Query.limit(1)]);
  const a=r.documents?.[0],uris=JSON.parse(a?.redirect_uris||'[]');
  const red=a?resolveRedirect(uris,redirect_uri):'';
  if(!red)return json({ok:true,redirect:''});
  return json({ok:true,redirect:withParams(red,{error:'access_denied',state:String(state||'').slice(0,500)})});
}

// ───── OAuth: endpoints públicos ─────
async function oauthToken(body, req) {
  let p={};
  if(typeof body==='object'&&body.grant_type) p=body;
  else try { for(const[k,v] of new URLSearchParams(typeof req.body === 'string' ? req.body : '')) p[k]=v; } catch(_){}
  const basic=getHeader(req, 'authorization');
  if(basic.toLowerCase().startsWith('basic ')){
    try{const[i,s]=atob(basic.slice(6)).split(':');p.client_id=p.client_id||i;p.client_secret=p.client_secret||s;}catch(_){}
  }
  if(p.grant_type!=='authorization_code')return oaErr('unsupported_grant_type','Solo authorization_code');
  const db=mkDB(),ar=await db.listDocuments(DB_ID,T.oauth_apps,[Query.equal('client_id',String(p.client_id||'')),Query.limit(1)]);
  if(!ar.total)return oaErr('invalid_client','client_id desconocido',401);
  const app=ar.documents[0];
  const cr=await db.listDocuments(DB_ID,T.oauth_codes,[Query.equal('code_hash',await sha256hex(String(p.code||''))),Query.limit(1)]);
  const fila=cr.documents?.[0];
  if(!fila||fila.app_id!==app.$id||fila.usado||new Date(fila.expira).getTime()<Date.now())return oaErr('invalid_grant','Código inválido o vencido');
  if(p.redirect_uri&&p.redirect_uri!==fila.redirect_uri)return oaErr('invalid_grant','redirect_uri no coincide');
  let auth=false;
  if(p.client_secret){
    const h=await sha256hex(String(p.client_secret));
    const ss=await db.listDocuments(DB_ID,T.oauth_secrets,[Query.equal('app_id',app.$id),Query.limit(5)]);
    const ok=ss.documents.find(s=>s.hash===h);
    if(!ok)return oaErr('invalid_client','client_secret incorrecto',401);
    await db.updateDocument(DB_ID,T.oauth_secrets,ok.$id,{ultimo_uso:new Date().toISOString()});
    auth=true;
  }
  if(fila.code_challenge){
    const enc2=new TextEncoder();
    const d=new Uint8Array(await crypto.subtle.digest('SHA-256',enc2.encode(String(p.code_verifier||''))));
    const v=btoa(String.fromCharCode(...d)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    if(v!==fila.code_challenge)return oaErr('invalid_grant','code_verifier incorrecto');
    auth=true;
  }
  if(!auth)return oaErr('invalid_client','Falta el client_secret',401);
  await db.updateDocument(DB_ID,T.oauth_codes,fila.$id,{usado:true});
  const tok='aplit_'+rand(32);
  await db.createDocument(DB_ID,T.oauth_tokens,ID.unique(),{token_hash:await sha256hex(tok),app_id:app.$id,user_email:fila.user_email,user_name:fila.user_name||'',expira:new Date(Date.now()+30*86400*1000).toISOString(),revocado:false});
  return json({access_token:tok,token_type:'bearer',expires_in:30*86400,scope:'perfil'});
}

async function oauthUserinfo(req) {
  const h=getHeader(req, 'authorization');
  const tok=h.toLowerCase().startsWith('bearer ')?h.slice(7).trim():'';
  if(!tok)return oaErr('invalid_token','Falta el access_token',401);
  const db=mkDB(),r=await db.listDocuments(DB_ID,T.oauth_tokens,[Query.equal('token_hash',await sha256hex(tok)),Query.limit(1)]);
  const t=r.documents?.[0];
  if(!t||t.revocado||new Date(t.expira).getTime()<Date.now())return oaErr('invalid_token','Token inválido o vencido',401);
  return json({sub:t.user_email,email:t.user_email,name:t.user_name||''});
}


// Appwrite Functions Node.js 22 entry point.
// The original business logic returns Web Response objects; this adapter
// forwards their status, headers and body through Appwrite's response API.
module.exports = async ({ req, res, log, error }) => {
  try {
    const ephemeralKey = getHeader(req, 'x-appwrite-key');
    if (!ephemeralKey && !API_KEY) {
      throw new Error('Appwrite no entregó x-appwrite-key y no hay APPWRITE_API_KEY de respaldo.');
    }
    return await functionKeyStorage.run(ephemeralKey || API_KEY, async () => {
      const result = await handleRequest({ req });
      const responseBody = await result.text();
      const responseHeaders = Object.fromEntries(result.headers.entries());
      return res.send(responseBody, result.status, responseHeaders);
    });
  } catch (e) {
    if (typeof error === 'function') error(e && e.stack ? e.stack : String(e));
    else console.error('APLI COP function:', e);
    return res.json({ error: 'Error interno de la función APLI COP' }, 500);
  }
};
