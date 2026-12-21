// Lee facturas de compra (PDF o texto copiado) y saca proveedor, número, fecha, total y productos.
// Funciona sin internet: pdf.js va incluido en vendor/pdfjs.

var pdfjsPromesa = null;
function cargarPdfjs(base){
  if(!pdfjsPromesa){
    pdfjsPromesa = import(base + 'vendor/pdfjs/pdf.min.mjs').then(function(m){
      m.GlobalWorkerOptions.workerSrc = base + 'vendor/pdfjs/pdf.worker.min.mjs';
      return m;
    });
  }
  return pdfjsPromesa;
}

// PDF → páginas → filas → celdas (textos en el orden en que se ven)
export async function leerPDF(datos, opciones){
  var base = (opciones && opciones.base) || './';
  var pdfjs = await cargarPdfjs(base);
  var documento = await pdfjs.getDocument({
    data: datos instanceof Uint8Array ? datos : new Uint8Array(datos),
    cMapUrl: base + 'vendor/pdfjs/cmaps/', cMapPacked: true, isEvalSupported: false
  }).promise;
  var paginas = [];
  for(var n = 1; n <= documento.numPages; n++){
    var pagina = await documento.getPage(n);
    var contenido = await pagina.getTextContent();
    var filas = [];
    contenido.items.forEach(function(it){
      if(!it.str || !it.str.trim()) return;
      var x = it.transform[4], y = it.transform[5];
      var fila = null;
      for(var i = 0; i < filas.length; i++){ if(Math.abs(filas[i].y - y) < 3){ fila = filas[i]; break; } }
      if(!fila){ fila = { y: y, celdas: [] }; filas.push(fila); }
      fila.celdas.push({ x: x, t: it.str.trim() });
    });
    filas.sort(function(a, b){ return b.y - a.y; });
    paginas.push(filas.map(function(f){
      f.celdas.sort(function(a, b){ return a.x - b.x; });
      return f.celdas.map(function(c){ return c.t; });
    }));
  }
  try{ documento.destroy(); }catch(e){}
  return paginas;
}

// Texto pegado → una "página" de filas. Las celdas se separan por tabulación o 2+ espacios.
export function textoAPaginas(texto){
  var filas = String(texto || '').replace(/\r/g, '').split('\n').map(function(l){
    return l.split(/\t| {2,}/).map(function(c){ return c.trim(); }).filter(Boolean);
  }).filter(function(f){ return f.length; });
  return [filas];
}

// "1.530.000" → 1530000 · "20,00" → 20 · "1,275" → 1275 · "27200.50" → 27200.5
export function numeroCO(s){
  s = String(s).replace(/[$\s]/g, '');
  if(!/^\d[\d.,]*$/.test(s)) return null;
  if(/^\d{1,3}([.,]\d{3})+$/.test(s)) return Number(s.replace(/[.,]/g, ''));
  var m = s.match(/^(\d{1,3}(?:([.,])\d{3})*)([.,])(\d{1,2})$/);
  if(m && m[2] !== m[3]) return Number(m[1].replace(/[.,]/g, '') + '.' + m[4]);
  if(/^\d+([.,]\d{1,2})?$/.test(s)) return Number(s.replace(',', '.'));
  return null;
}
function esNumero(tok){ return /^\$?\d[\d.,]*%?$/.test(tok) && tok.slice(-1) !== '%' && numeroCO(tok) != null; }
function pareceCodigo(tok){ return tok.length >= 2 && tok.length <= 30 && /[\d-]/.test(tok) && /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(tok); }

// Busca cantidad × precio = total dentro de una lista de tokens. Devuelve los índices o null.
function buscarTrio(toks){
  var nums = [];
  toks.forEach(function(t, i){ if(esNumero(t)) nums.push({ i: i, v: numeroCO(t) }); });
  for(var k = nums.length - 1; k >= 2; k--){
    var t = nums[k].v; if(t < 10) continue;
    for(var j = k - 1; j >= 1; j--){
      var p = nums[j].v; if(p < 10) continue;
      for(var i = j - 1; i >= 0; i--){
        var q = nums[i].v;
        if(q > 0 && q <= 100000 && Math.abs(q * p - t) <= Math.max(2, t * 0.002)){
          return { iq: nums[i].i, ip: nums[j].i, it: nums[k].i, q: q, p: p, t: t };
        }
      }
    }
  }
  return null;
}

function separarTokens(celdas){
  var toks = [];
  celdas.forEach(function(c){
    // las fechas no son números de la tabla
    c.replace(/\b\d{1,2}[\/-]\d{1,2}[\/-]\d{2,4}\b/g, ' ').split(/\s+/).forEach(function(t){ if(t) toks.push(t); });
  });
  return toks;
}

function armarLinea(pre, trio){
  var codigo = '';
  var resto = pre.slice();
  // número de renglón (1, 2, 3…) antes del código
  if(resto.length > 2 && /^\d{1,3}$/.test(resto[0]) && pareceCodigo(resto[1])) resto.shift();
  if(resto.length > 1 && pareceCodigo(resto[0])) codigo = resto.shift();
  var descripcion = resto.join(' ').replace(/\s+/g, ' ').trim();
  return { codigo: codigo.toUpperCase(), descripcion: descripcion, cantidad: trio.q, precio: trio.p, subtotal: trio.t };
}

function tituloPropio(s){
  if(s !== s.toUpperCase()) return s;
  return s.toLowerCase().replace(/(^|[\s.-])([a-záéíóúñ])/g, function(m, a, b){ return a + b.toUpperCase(); })
    .replace(/\b(Sas|S\.a\.s\.?|Ltda\.?|S\.a\.?|Eu|Ci)\b/g, function(m){ return m.toUpperCase(); });
}

export function parsearFactura(paginas){
  var r = { proveedor: '', numero: '', fecha: '', total: 0, lineas: [] };
  var todas = [];
  var fechaDeFila = false; // se prefiere la fecha que está junto a la palabra "FECHA"
  paginas.forEach(function(filas, pi){ filas.forEach(function(f){ todas.push({ pag: pi, celdas: f }); }); });

  // --- Encabezado ---
  var tipos = /^(cotizaci[oó]n|factura(\s+(de\s+venta|electr[oó]nica|de\s+compra))*|remisi[oó]n|pedido|cuenta\s+de\s+cobro|orden\s+de\s+compra)$/i;
  for(var a = 0; a < Math.min(todas.length, 8) && !r.proveedor; a++){
    var c0 = todas[a].celdas.filter(function(c){ return !tipos.test(c.trim()) && /[a-záéíóúñ]{3}/i.test(c) && !/@|https?:|www\.|^nit\b|^tel/i.test(c); });
    if(c0.length) r.proveedor = tituloPropio(c0[0].replace(/\s+/g, ' ').trim()
      .replace(/\s+(cotizaci[oó]n|factura(\s+(de\s+venta|electr[oó]nica))*|remisi[oó]n|pedido)\b.*$/i, ''));
  }
  todas.forEach(function(f, ix){
    var txt = f.celdas.join(' ');
    var sig = todas[ix + 1];
    if(f.celdas.length === 1 && sig && sig.celdas.length === 1) txt += ' ' + sig.celdas[0];
    if(!r.numero){
      var mn = txt.match(/\b(?:N[UÚ]MERO|FACTURA(?:\s+(?:DE\s+VENTA|ELECTR[OÓ]NICA))*\s*(?:N[O°º]\.?)|COTIZACI[OÓ]N\s*(?:N[O°º]\.?)|N[°º]\.?|No\.)\s*:?\s*([A-Z]{0,6}[- ]?\d{2,})\b/i);
      if(mn) r.numero = mn[1].replace(/\s+/g, ' ').trim();
    }
    if(!r.fecha || (!fechaDeFila && /fecha/i.test(txt))){
      var mf = txt.match(/\b(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})\b/);
      var mi = txt.match(/\b(20\d\d)-(\d\d)-(\d\d)\b/);
      var encontrada = '';
      if(mi) encontrada = mi[1] + '-' + mi[2] + '-' + mi[3];
      else if(mf){
        var an = mf[3].length === 2 ? '20' + mf[3] : mf[3];
        var mes = Number(mf[2]), dia = Number(mf[1]);
        if(mes >= 1 && mes <= 12 && dia >= 1 && dia <= 31) encontrada = an + '-' + String(mes).padStart(2, '0') + '-' + String(dia).padStart(2, '0');
      }
      if(encontrada){ r.fecha = encontrada; if(/fecha/i.test(txt)) fechaDeFila = true; }
    }
    if(/^\s*(valor\s+)?(total(\s+(a\s+pagar|factura|general|neto))?|neto\s+a\s+pagar)\b/i.test(txt) && !/sub\s*total/i.test(txt)){
      var toksT = separarTokens([txt]).filter(esNumero);
      if(toksT.length) r.total = numeroCO(toksT[toksT.length - 1]);
    }
  });

  // --- Productos ---
  // Fila por fila: si una fila trae cantidad × precio = total, es un producto.
  var lineas = [];
  var sueltas = []; // celdas de filas sin trío (por si el texto pegado viene una celda por renglón)
  var usadasFila = 0;
  todas.forEach(function(f, idx){
    var toks = separarTokens(f.celdas);
    var trio = buscarTrio(toks);
    if(trio){
      var l = armarLinea(toks.slice(0, trio.iq), trio);
      l.pagina = f.pag; l.orden = idx;
      lineas.push(l); usadasFila++;
    }
  });

  // Texto pegado con una celda por renglón: se recorre como una sola tira.
  if(usadasFila < 2){
    var celdas = [];
    todas.forEach(function(f){ f.celdas.forEach(function(c){ celdas.push({ t: c, pag: f.pag }); }); });
    var lineasTira = [];
    var desde = 0;
    for(var k = 2; k < celdas.length; k++){
      var tr = [celdas[k - 2].t, celdas[k - 1].t, celdas[k].t];
      if(!tr.every(esNumero)) continue;
      var q = numeroCO(tr[0]), p = numeroCO(tr[1]), t = numeroCO(tr[2]);
      if(!(q > 0 && q <= 100000 && p >= 10 && Math.abs(q * p - t) <= Math.max(2, t * 0.002))) continue;
      // las 2 celdas antes de la cantidad: código y descripción
      var c1 = k - 3 >= desde ? celdas[k - 3].t : '';
      var c2 = k - 4 >= desde ? celdas[k - 4].t : '';
      var lt;
      if(c1 && pareceCodigo(c1) && !/\s/.test(c1) && (!c2 || esNumero(c1))){
        lt = { codigo: c1.toUpperCase(), descripcion: '', cantidad: q, precio: p, subtotal: t };
      } else {
        lt = { codigo: (c2 && pareceCodigo(c2)) ? c2.toUpperCase() : '', descripcion: c1, cantidad: q, precio: p, subtotal: t };
      }
      lt.pagina = celdas[k].pag; lt.orden = k;
      lineasTira.push(lt);
      desde = k + 1;
    }
    if(lineasTira.length > lineas.length) lineas = lineasTira;
  }

  // Filas repetidas (mismo código, cantidad y precio): pasa cuando la tabla sigue en la otra hoja.
  lineas.forEach(function(l, i){
    for(var j = 0; j < i; j++){
      var o = lineas[j];
      if(!o.repetida && o.codigo === l.codigo && o.cantidad === l.cantidad && o.precio === l.precio && (l.codigo || o.descripcion === l.descripcion)){
        l.repetida = true;
        if(o.descripcion) l.descripcion = o.descripcion;
        break;
      }
    }
  });
  r.lineas = lineas;
  r.suma = lineas.reduce(function(s, l){ return s + (l.repetida ? 0 : l.subtotal); }, 0);
  // Datos del proveedor: se buscan en el encabezado (antes de los datos del cliente)
  var enc = [];
  for(var e = 0; e < todas.length && e < 14; e++){
    var tx = todas[e].celdas.join(' ');
    if(/\b(cliente|se[ñn]or(es)?|adquiriente|comprador)\b/i.test(tx)) break;
    enc.push(tx);
  }
  var encT = enc.join('\n');
  var pd = { nit:'', telefono:'', direccion:'', ciudad:'', correo:'' };
  var mNit = encT.match(/NIT[^\d]{0,6}([\d.]{6,15}(?:\s*-\s*\d)?)/i) || encT.match(/\b([89]\d{8}(?:-\d)?)\b/);
  if(mNit) pd.nit = mNit[1].replace(/\s+/g, '');
  var mTel = encT.match(/\b(3\d{9}|60\d{8})\b/);
  if(mTel) pd.telefono = mTel[1];
  var mCor = encT.match(/[\w.+-]+@[\w-]+\.[\w.]+/);
  if(mCor) pd.correo = mCor[0];
  // dirección: la celda del encabezado que empieza como dirección (CL, CRA, AV…)
  for(var e2 = 0; e2 < Math.min(todas.length, enc.length) && !pd.direccion; e2++){
    todas[e2].celdas.forEach(function(c){
      if(!pd.direccion && /^(?:direcci[oó]n:?\s*)?(CL|CALLE|CRA|CR|KR|CARRERA|AV|AVENIDA|DG|DIAGONAL|TV|TRANSVERSAL|MZ)\.?\s+\S/i.test(c.trim()))
        pd.direccion = c.trim().replace(/^direcci[oó]n:?\s*/i, '').replace(/\s+(TEL|NIT|IVA|CEL|ASESOR)\b.*$/i, '').replace(/\s+\d{7,}.*$/, '').trim();
    });
  }
  r.proveedorDatos = pd;
  return r;
}

// ---------- RUT (formulario 001 de la DIAN) ----------
function dvNit(nit){
  var w = [3,7,13,17,19,23,29,37,41,43,47,53,59,67,71];
  var s = String(nit).replace(/\D/g, '').split('').reverse().reduce(function(a, d, i){ return a + Number(d) * w[i]; }, 0);
  var r = s % 11; return String(r > 1 ? 11 - r : r);
}
export { dvNit };
export function leerRUT(paginas){
  var filas = [];
  paginas.forEach(function(p){ p.forEach(function(f){ filas.push(f); }); });
  var idx = function(re){ for(var i = 0; i < filas.length; i++){ if(filas[i].some(function(c){ return re.test(c); })) return i; } return -1; };
  var despues = function(re){ var i = idx(re); return i > -1 && filas[i+1] ? filas[i+1] : []; };
  var enFila = function(re){ var i = idx(re); if(i < 0) return ''; var f = filas[i]; var k = f.findIndex(function(c){ return re.test(c); }); return f.slice(k+1).join(' ').trim(); };
  var r = {};
  // nombres
  var nom = despues(/31\.\s*Primer apellido/i);
  r.primerApellido = nom[0] || ''; r.segundoApellido = nom[1] || ''; r.primerNombre = nom[2] || ''; r.otrosNombres = nom.slice(3).join(' ');
  r.razonSocial = enFila(/35\.\s*Raz[oó]n social/i);
  // identificación
  var ident = despues(/24\.\s*Tipo de contribuyente/i);
  var celdaNum = ident.find(function(c){ return /^(\d\s){5,}\d$/.test(c); }) || '';
  r.numero = celdaNum.replace(/\s/g, '');
  r.tipoContribuyente = ident[0] || '';
  r.tipoDocumento = ident.find(function(c){ return /c[eé]dula|nit|pasaporte|extranjer/i.test(c); }) || '';
  if(!r.numero){
    var filaNit = despues(/5\.\s*N[uú]mero de Identificaci[oó]n Tributaria/i).join('');
    r.numero = filaNit.slice(0, 10);
  }
  var filaNit2 = despues(/5\.\s*N[uú]mero de Identificaci[oó]n Tributaria/i).join('');
  var dvLeido = filaNit2.indexOf(r.numero) === 0 ? filaNit2.charAt(r.numero.length) : '';
  r.dv = dvNit(r.numero);
  r.dvCoincide = !dvLeido || dvLeido === r.dv;
  // ubicación
  var ubic = despues(/38\.\s*Pa[ií]s/i);
  var nombres = ubic.filter(function(c){ return /[a-záéíóúñ]/i.test(c) && !/^colombia$/i.test(c); });
  r.departamento = nombres[0] || ''; r.municipio = nombres[1] || '';
  var codigos = [], actual = '';
  ubic.forEach(function(c){ if(/^\d$/.test(c)) actual += c; else { if(actual) codigos.push(actual); actual = ''; } });
  if(actual) codigos.push(actual);
  // codigos: [país, depto, municipio]
  r.codDepartamento = codigos[1] || ''; r.codMunicipio = (codigos[1] || '') + (codigos[2] || '');
  r.pais = 'Colombia';
  r.direccion = despues(/41\.\s*Direcci[oó]n principal/i).join(' ').trim();
  r.correo = enFila(/42\.\s*Correo/i).toLowerCase();
  var tel = enFila(/44\.\s*Tel[eé]fono 1/i).replace(/45\..*$/, '');
  r.telefono = tel.replace(/\D/g, '');
  // actividad económica (CIIU principal)
  var act = despues(/46\.\s*C[oó]digo/i).join('');
  r.ciiu = act.slice(0, 4);
  // responsabilidades
  r.responsabilidades = filas.map(function(f){ return f.join(' '); }).filter(function(t){ return /^\d{1,2}\s*-\s*\S/.test(t); });
  var mat = enFila(/77\.\s*No\.\s*Matr[ií]cula/i).replace(/\D/g, '');
  r.matricula = mat;
  r.valido = !!(r.numero && r.primerApellido && r.direccion);
  return r;
}

// ---------- Ver un PDF como imágenes (para mostrarlo dentro de la app) ----------
export async function pdfAImagenes(datos, opciones){
  var base = (opciones && opciones.base) || './';
  var escala = (opciones && opciones.escala) || 2;
  var pdfjs = await cargarPdfjs(base);
  var documento = await pdfjs.getDocument({
    data: datos instanceof Uint8Array ? datos : new Uint8Array(datos),
    cMapUrl: base + 'vendor/pdfjs/cmaps/', cMapPacked: true, isEvalSupported: false
  }).promise;
  var imagenes = [];
  for(var n = 1; n <= documento.numPages; n++){
    var pagina = await documento.getPage(n);
    var vista = pagina.getViewport({ scale: escala });
    var lienzo = document.createElement('canvas');
    lienzo.width = Math.ceil(vista.width); lienzo.height = Math.ceil(vista.height);
    var ctx = lienzo.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, lienzo.width, lienzo.height);
    await pagina.render({ canvasContext: ctx, viewport: vista }).promise;
    imagenes.push(lienzo.toDataURL('image/jpeg', 0.9));
  }
  try{ documento.destroy(); }catch(e){}
  return imagenes;
}

// ---------- Lectura de facturas con IA (Gemini, plan gratuito de Google AI Studio) ----------
var GEMINI = 'https://generativelanguage.googleapis.com/v1beta/';
// Envía la clave en el encabezado x-goog-api-key (sirve para claves AIza… y las nuevas AQ.…);
// si Google la rechaza así, reintenta con ?key= en la dirección.
// ms: tiempo máximo de espera. Si Google no contesta a tiempo se corta (antes podía quedarse colgado para siempre).
async function conLimite(url, opciones, ms){
  var ctl = new AbortController();
  var t = setTimeout(function(){ ctl.abort(); }, ms || 60000);
  try{ return await fetch(url, Object.assign({}, opciones, { signal: ctl.signal })); }
  catch(e){ if(ctl.signal.aborted) throw { code:'gemini', status:408, message:'Google no respondió en ' + Math.round((ms || 60000) / 1000) + ' segundos' }; throw e; }
  finally{ clearTimeout(t); }
}
async function pedirGemini(ruta, clave, opciones, ms){
  opciones = opciones || {};
  var hdr = Object.assign({}, opciones.headers || {}, { 'x-goog-api-key': clave });
  var r = null;
  try{ r = await conLimite(GEMINI + ruta, Object.assign({}, opciones, { headers: hdr }), ms); }catch(e){ if(e && e.status === 408) throw e; r = null; }
  if(r && (r.ok || [400, 401, 403].indexOf(r.status) === -1)) return r;
  var r2 = null;
  try{ r2 = await conLimite(GEMINI + ruta + (ruta.indexOf('?') > -1 ? '&' : '?') + 'key=' + encodeURIComponent(clave), opciones, ms); }catch(e){ if(e && e.status === 408) throw e; r2 = null; }
  if(r2 && (r2.ok || !r)) return r2;
  if(r) return r;
  throw { code:'gemini', message:'No hay conexión con Google. Revisa tu internet.' };
}
function versionModelo(nombre){
  var m = String(nombre).match(/(\d+(?:\.\d+)?)/); return m ? Number(m[1]) : 0;
}
// Modelo predeterminado (el que mejor ha leído las facturas). Si falla, se prueban los demás.
export var MODELO_PREFERIDO = 'gemini-3.6-flash';
// Familia de un modelo: versión + si es lite (gemini-3.8-flash y gemini-3.8-flash-001 son la misma)
export function familiaModelo(m){ return versionModelo(m) + (/lite/i.test(m) ? '-lite' : ''); }
// Todos los modelos Flash útiles, del mejor al menos preferido.
// Se excluyen los alias «latest»: apuntan al modelo más nuevo, que suele ser el más saturado.
export async function listarModelosGemini(clave){
  var r = await pedirGemini('models?pageSize=200', clave, null, 20000);
  var j = await r.json().catch(function(){ return {}; });
  if(!r.ok) throw { code:'gemini', status:r.status, message:(j.error && j.error.message) || ('Error ' + r.status) };
  var modelos = (j.models || []).filter(function(m){
    var n = String(m.name || '');
    return (m.supportedGenerationMethods || []).indexOf('generateContent') !== -1 && /flash/i.test(n)
      && !/(image|tts|audio|live|embedding|thinking-exp|native|latest)/i.test(n);
  }).map(function(m){ return String(m.name).replace(/^models\//, ''); });
  if(!modelos.length) throw { code:'gemini', message:'Tu clave no tiene modelos Gemini Flash disponibles.' };
  modelos.sort(function(a, b){
    var fa = a === MODELO_PREFERIDO ? 0 : 1, fb = b === MODELO_PREFERIDO ? 0 : 1;
    if(fa !== fb) return fa - fb;
    var pa = /preview|exp/i.test(a) ? 1 : 0, pb = /preview|exp/i.test(b) ? 1 : 0;
    var la = /lite/i.test(a) ? 1 : 0, lb = /lite/i.test(b) ? 1 : 0;
    return (pa - pb) || (la - lb) || (versionModelo(b) - versionModelo(a));
  });
  return modelos;
}
// Prueba real: le pide al modelo una respuesta mínima. Devuelve null si responde, o el error.
export async function probarModeloGemini(clave, modelo){
  var r = await pedirGemini('models/' + encodeURIComponent(modelo) + ':generateContent', clave, {
    method:'POST', headers:{ 'Content-Type':'application/json' },
    body: JSON.stringify({ contents:[{ role:'user', parts:[{ text:'Responde solo: OK' }] }] })
  }, 25000).catch(function(e){ return { ok:false, status:e.status || 0, json:function(){ return Promise.resolve({ error:{ message:e.message } }); } }; });
  if(r.ok) return null;
  var j = await r.json().catch(function(){ return {}; });
  return { code:'gemini', status:r.status, message:(j.error && j.error.message) || ('Error ' + r.status), modelo:modelo };
}
// Elige el primer modelo Flash que de verdad responde (no solo el que aparece en la lista).
// evitar: familias de modelos que ya fallaron.
export async function elegirModeloGemini(clave, evitar){
  evitar = evitar || [];
  var lista = (await listarModelosGemini(clave)).filter(function(m){ return evitar.indexOf(familiaModelo(m)) === -1; });
  var probadas = {}, ultimo = null;
  for(var i = 0; i < lista.length; i++){
    var fam = familiaModelo(lista[i]);
    if(probadas[fam]) continue;
    probadas[fam] = 1;
    var e = await probarModeloGemini(clave, lista[i]);
    if(!e) return lista[i];
    ultimo = e;
    if([400, 401, 403].indexOf(e.status) > -1) throw e;   // clave mala: no tiene sentido seguir probando
    if(Object.keys(probadas).length >= 6) break;
  }
  throw ultimo || { code:'gemini', message:'Ningún modelo de Gemini respondió.' };
}

var PROMPT_FACTURA = 'Eres un asistente que lee facturas de compra colombianas (pesos colombianos). ' +
  'Lee la imagen o el documento y devuelve SOLO un JSON con esta forma exacta:\n' +
  '{"proveedor":{"nombre":"","nit":"","telefono":"","direccion":"","ciudad":"","correo":""},' +
  '"numero":"","fecha":"AAAA-MM-DD","total":0,' +
  '"items":[{"codigo":"","descripcion":"","cantidad":0,"precio_unitario":0,"subtotal":0}]}\n' +
  'Reglas: el proveedor es quien VENDE (no el cliente). Los números van sin puntos de miles ni signo $ (ej. 1530000). ' +
  'En Colombia el punto separa miles y la coma los decimales ("1.530.000" = 1530000; "20,00" = 20). ' +
  'precio_unitario es el precio por unidad con IVA si la factura lo trae incluido. ' +
  'Incluye todos los renglones de productos, una sola vez cada uno (si una fila se repite por salto de página, no la dupliques). ' +
  'Si un dato no aparece, deja "" o 0. No inventes datos. ' +
  'Si recibes varias imágenes o páginas, son páginas de UNA MISMA factura: devuelve una sola factura con todos los renglones de todas las páginas, ' +
  'sin repetir los que aparezcan dos veces (por ejemplo, un renglón que se repite al cambiar de hoja), y toma el total de la página donde aparezca.';

function aBase64(bytes){
  var bin = '', paso = 0x8000;
  for(var i = 0; i < bytes.length; i += paso){ bin += String.fromCharCode.apply(null, bytes.subarray(i, i + paso)); }
  return btoa(bin);
}
// datos: Uint8Array o ArrayBuffer · mime: image/jpeg, application/pdf…
// partes: [{bytes, mime}] (una o varias páginas). Por compatibilidad también acepta (bytes, mime).
export async function leerFacturaConIA(datos, mime, clave, modelo){
  var partes = Array.isArray(datos) ? datos : [{ bytes:datos, mime:mime }];
  var piezas = [{ text: PROMPT_FACTURA }].concat(partes.map(function(pz){
    var b = pz.bytes instanceof Uint8Array ? pz.bytes : new Uint8Array(pz.bytes);
    return { inline_data: { mime_type: pz.mime, data: aBase64(b) } };
  }));
  var cuerpo = {
    contents: [{ role:'user', parts: piezas }],
    generationConfig: { responseMimeType: 'application/json' }
  };
  var r = await pedirGemini('models/' + encodeURIComponent(modelo) + ':generateContent', clave, {
    method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify(cuerpo)
  }, (typeof window !== 'undefined' && window.__limiteGemini) || 60000);
  var j = await r.json().catch(function(){ return {}; });
  if(!r.ok) throw { code:'gemini', status:r.status, message:(j.error && j.error.message) || ('Error ' + r.status) };
  var texto = (((j.candidates || [])[0] || {}).content || {}).parts;
  texto = (texto || []).map(function(p){ return p.text || ''; }).join('');
  return interpretarRespuestaIA(texto);
}

// Convierte la respuesta de cualquier IA (texto con un JSON) en las líneas de la factura
function interpretarRespuestaIA(texto){
  var limpio = String(texto || '').replace(/^[\s\S]*?```(?:json)?\s*/i, function(m){ return /```/.test(m) ? '' : m; }).replace(/```[\s\S]*$/, '').trim();
  var obj = null;
  try{ obj = JSON.parse(limpio); }catch(e){
    // algunos modelos escriben texto antes o después del JSON: se toma del primer { al último }
    var a = limpio.indexOf('{'), b = limpio.lastIndexOf('}');
    if(a > -1 && b > a){ try{ obj = JSON.parse(limpio.slice(a, b + 1)); }catch(e2){ obj = null; } }
  }
  if(!obj) throw { code:'gemini', status:422, message:'La IA no devolvió datos legibles' };
  var num = function(v){ if(typeof v === 'number') return v; var n = numeroCO(String(v || '').replace(/[^\d.,]/g, '')); return n == null ? 0 : n; };
  var items = (obj.items || []).map(function(it){
    var q = num(it.cantidad), p = num(it.precio_unitario), t = num(it.subtotal);
    if(!t && q && p) t = Math.round(q * p);
    if(!p && q && t) p = Math.round(t / q);
    return { codigo: String(it.codigo || '').trim().toUpperCase(), descripcion: String(it.descripcion || '').trim(), cantidad: q, precio: p, subtotal: t };
  }).filter(function(l){ return l.cantidad > 0 && (l.precio > 0 || l.subtotal > 0); });
  var prov = obj.proveedor || {};
  var fecha = String(obj.fecha || '');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(fecha)){
    var mf = fecha.match(/(\d{1,2})[\/-](\d{1,2})[\/-](\d{2,4})/);
    fecha = mf ? ((mf[3].length === 2 ? '20' + mf[3] : mf[3]) + '-' + String(mf[2]).padStart(2, '0') + '-' + String(mf[1]).padStart(2, '0')) : '';
  }
  return {
    proveedor: String(prov.nombre || '').trim(),
    proveedorDatos: { nit: String(prov.nit || '').trim(), telefono: String(prov.telefono || '').trim(), direccion: String(prov.direccion || '').trim(), ciudad: String(prov.ciudad || '').trim(), correo: String(prov.correo || '').trim() },
    numero: String(obj.numero || '').trim(), fecha: fecha, total: num(obj.total),
    lineas: items, suma: items.reduce(function(s, l){ return s + l.subtotal; }, 0), porIA: true
  };
}

// ---------- Respaldo gratis: OpenRouter (modelos ":free" que leen imágenes) ----------
// Acepta llamadas directas desde el navegador. Con 4-6 facturas al mes sobra su límite gratis (50 al día).
var OPENROUTER = 'https://openrouter.ai/api/v1/';
var PREFERENCIA_OR = [/qwen/i, /gemma/i, /nemotron/i, /glm/i, /llama/i, /mistral|pixtral/i, /ling/i];
function rangoOR(id){ for(var i = 0; i < PREFERENCIA_OR.length; i++){ if(PREFERENCIA_OR[i].test(id)) return i; } return 99; }
export async function listarModelosOpenRouter(){
  var r = await conLimite(OPENROUTER + 'models', {}, 20000);
  var j = await r.json().catch(function(){ return {}; });
  if(!r.ok) throw { code:'gemini', status:r.status, message:(j.error && j.error.message) || ('Error ' + r.status) };
  return (j.data || []).filter(function(m){
    var arch = m.architecture || {};
    var entra = arch.input_modalities || String(arch.modality || '').split('->')[0].split('+');
    return /:free$/.test(String(m.id)) && entra.indexOf('image') > -1;
  }).sort(function(a, b){
    return (rangoOR(a.id) - rangoOR(b.id)) || ((b.context_length || 0) - (a.context_length || 0));
  }).map(function(m){ return m.id; });
}
// Revisa que la clave sirva (sin gastar solicitudes)
export async function probarClaveOpenRouter(clave){
  var r = await conLimite(OPENROUTER + 'key', { headers:{ 'Authorization':'Bearer ' + clave } }, 20000);
  if(r.status === 404) r = await conLimite(OPENROUTER + 'auth/key', { headers:{ 'Authorization':'Bearer ' + clave } }, 20000);
  if(r.ok) return true;
  var j = await r.json().catch(function(){ return {}; });
  throw { code:'gemini', status:r.status, message:(j.error && j.error.message) || ('Error ' + r.status) };
}
// imagenes: lista de dataURL (image/jpeg)
export async function leerFacturaConOpenRouter(imagenes, clave, modelo){
  var contenido = [{ type:'text', text: PROMPT_FACTURA }].concat(imagenes.map(function(u){ return { type:'image_url', image_url:{ url:u } }; }));
  var r = await conLimite(OPENROUTER + 'chat/completions', {
    method:'POST',
    headers:{ 'Authorization':'Bearer ' + clave, 'Content-Type':'application/json', 'X-Title':'Casa LED' },
    body: JSON.stringify({ model:modelo, messages:[{ role:'user', content:contenido }] })
  }, (typeof window !== 'undefined' && window.__limiteGemini) || 60000);
  var j = await r.json().catch(function(){ return {}; });
  if(!r.ok || j.error){
    var st = r.ok ? Number((j.error && j.error.code) || 502) : r.status;
    throw { code:'gemini', status:st, message:(j.error && j.error.message) || ('Error ' + r.status) };
  }
  var msg = ((j.choices || [])[0] || {}).message || {};
  var texto = typeof msg.content === 'string' ? msg.content : (msg.content || []).map(function(p){ return p.text || ''; }).join('');
  return interpretarRespuestaIA(texto);
}
