// =====================================================================
//  Mis Finanzas — función "finanzas-ia" (Supabase Edge Function, proyecto "gastos")
//  Recibe el TEXTO que dictaste o escribiste (nunca audio) y ejemplos de cómo anotás
//  (los elige la app de tu catálogo), y devuelve las filas propuestas en JSON.
//  La clave de OpenAI vive acá como secreto (OPENAI_API_KEY); nunca llega a la app.
//  Modelo: gpt-6-luna (el más barato); se cambia con el secreto OPENAI_MODEL.
//  Tope de usos: función SQL fin_usar_ia (solo responde al dueño), 40/día y 200/mes
//  (secretos IA_MAX_DIA / IA_MAX_MES).
// =====================================================================

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const S = { type: 'string' };
const FILA = {
  type: 'object',
  properties: {
    tipo: { type: 'string', enum: ['Gasto', 'Ingreso', 'Transferencia'] },
    fecha: S,
    categoria: S, razon: S, donde: S, donde2: S, localidad: S,
    monto: { type: 'number' },
    moneda: { type: 'string', enum: ['ARS', 'USD'] },
    cuenta: S,
    cuenta_destino: S,
    nota: S,
    devolucion: { type: 'boolean' },
    sale: { type: 'boolean' },
    cuotas: { type: 'integer' },
    revisar: { type: 'boolean' },
    dudas: S,
    opciones: {
      type: 'array',
      items: { type: 'object', properties: { categoria: S, razon: S, donde: S, donde2: S }, required: ['categoria', 'razon', 'donde', 'donde2'], additionalProperties: false },
    },
  },
  required: ['tipo', 'fecha', 'categoria', 'razon', 'donde', 'donde2', 'localidad', 'monto', 'moneda', 'cuenta', 'cuenta_destino', 'nota', 'devolucion', 'sale', 'cuotas', 'revisar', 'dudas', 'opciones'],
  additionalProperties: false,
};
const ESFUERZOS = ['low', 'medium', 'high'];   // cuánto razona el modelo (más = acierta más, tarda más)
const SCHEMA = {
  type: 'object',
  properties: { filas: { type: 'array', items: FILA } },
  required: ['filas'], additionalProperties: false,
};

const SISTEMA = `Sos el asistente de la planilla de finanzas personales de una persona de Argentina. Te cuenta (casi siempre dictado por voz, en castellano rioplatense) en qué gastó, qué cobró o qué plata movió entre cuentas, y vos armás las FILAS para su planilla, escritas EXACTAMENTE como las escribe él.

El texto viene de un DICTADO del celular: puede tener palabras mal transcriptas, cortadas o que suenan parecido. Interpretá por cómo suena y por el contexto.

Cada fila tiene: tipo, fecha, categoria, razon, donde, donde2, localidad, monto, moneda, cuenta, cuenta_destino, nota, devolucion, sale, cuotas, revisar, dudas, opciones.

Reglas:
- Una fila por cada gasto, ingreso o transferencia que mencione. Si en una frase cuenta varias cosas, devolvé varias filas.
- Si cuenta algo que hizo y que en los ejemplos es un gasto (ej. "fui a jugar al fútbol") pero NO dice cuánto, IGUAL armá la fila con monto 0 y poné en "dudas" "no dijo el monto" (la app completa el de la última vez). Devolvé cero filas solo si el texto no habla de nada que se anote.
- tipo: "Gasto" (pagó algo), "Ingreso" (le entró plata: sueldo, cobró un trabajo, intereses, y TODOS los préstamos, ver PRÉSTAMOS) o "Transferencia" (movió SU plata de una cuenta suya a otra suya; ej. "pasé 100 mil de Santander a Mercado Pago").
- monto: número positivo (0 si no lo dijo), sin signo, en la moneda que dijo. "24 lucas" o "24 mil" = 24000; "una luca" = 1000; "dos palos" = 2000000. moneda: "ARS" salvo que diga dólares ("USD").
- devolucion: DEVOLUCIONES DE GASTOS. Cuando alguien le pasa/devuelve plata por algo que él pagó ("me pasaron", "me devolvieron", "me transfirieron su parte", "me pagaron lo de la cena"), NO es un Ingreso: es una fila tipo "Gasto" con devolucion=true y EXACTAMENTE la misma categoria, razon, donde, donde2 y localidad que el gasto al que corresponde (en la planilla va como la misma fila en negativo). Si en el mismo relato está el gasto, copiá sus valores; si no, usá la combinación de los ejemplos marcados "devolución" o la del gasto que describe. La cuenta es a dónde le llegó la plata, no con qué pagó él: si no lo dice, usá la cuenta más usada en los ejemplos marcados "devolución" (casi siempre MP) y mencionalo en "dudas". En todo lo demás devolucion=false.
- PRÉSTAMOS (plata que va y viene con otra persona: papá, mamá, un amigo): SIEMPRE tipo "Ingreso", categoria "Préstamo", razon = la persona escrita como en los ejemplos ("Papá", "Mamá", "Nacho"…; si dice "mis viejos" o "mi familia", "Familia"), donde y donde2 "", devolucion=false, opciones=[]. Una fila por CADA movimiento de plata, con sale=true si la plata SALIÓ de una cuenta de él y sale=false si ENTRÓ. "cuenta" es la de él en ese movimiento.
  · Pagó algo QUE ES PARA OTRA PERSONA con su tarjeta o su cuenta, y esa persona le pasó la plata = DOS filas: lo que pagó (sale=true, con qué pagó) y lo que le pasaron (sale=false, a dónde le llegó). Cada una con SU monto: si le pasaron de más o de menos, NO los iguales ni agregues otra fila, la diferencia queda sola como préstamo. Si dice un solo monto para las dos, usá el mismo en ambas. Ej.: "le pagué el seguro a mi papá con la visa, 54.007, y me pasó 54 mil por mercado pago" → (Préstamo, Papá, 54007, crédito, sale=true) y (Préstamo, Papá, 54000, MP, sale=false).
  · Cambio de plata con alguien ("mi mamá me dio 80 mil en efectivo y yo se los pasé por mercado pago") = DOS filas: Efectivo sale=false y MP sale=true. NO es Transferencia: la Transferencia es solo entre cuentas de él, sin otra persona.
  · CUÁNTAS FILAS: contá las cuentas de ÉL que nombra. Si nombra DOS (una con la que pagó y otra donde recibió), son SIEMPRE DOS filas, aunque diga "un préstamo", "tuve un préstamo de papá" o "papá me prestó", aunque dé un solo monto (va el mismo en las dos) y aunque no diga qué pagó.
  · Las cuentas de crédito (Crédito, Mercado Crédito) solo sirven para PAGAR: si nombra una tarjeta o cuenta de crédito en un préstamo, esa es la fila sale=true, y "recibí / me pasó / me llegó en X" es la fila sale=false. Nunca pongas sale=false en una cuenta de crédito.
  · Las cuotas también son de lo que PAGÓ: van en "cuotas" de la fila sale=true, nunca en "nota" ni en la fila sale=false. Si hay cuotas, hay sí o sí una fila sale=true.
  · Ej.: "tuve un préstamo de mi mamá de 50 mil con la visa en 3 cuotas sin interés, recibí la plata en efectivo" → (Préstamo, Mamá, 50000, crédito, sale=true, cuotas 3) y (Préstamo, Mamá, 50000, Efectivo, sale=false, cuotas 0), las dos con nota "".
  · Una sola punta (nombra una sola cuenta, o ninguna) = UNA fila: "le presté 20 lucas a Nacho" o "le devolví a papá lo que le debía" → sale=true; "papá me prestó 50 mil" o "Nacho me devolvió lo que le presté" → sale=false. Si pagó algo para otro y no contó que ya se lo pasaron, solo la fila sale=true: no inventes la otra.
  · Si se la pasaron pero no dice a dónde, usá MP y avisalo en "dudas". Lo que pagó para el otro (el seguro, la luz…) va en "nota" de la fila sale=true.
  · Diferencia con devolucion: si el gasto es SUYO o compartido y le devuelven una parte (la cena con amigos, la nafta), es Gasto con devolucion=true, no préstamo. Si dice "préstamo", "le presté", "me prestó", "le debo" o "me debe", es préstamo.
- sale: true solo en préstamos donde la plata salió de él. En todo lo demás false.
- cuotas: cantidad de cuotas SIN INTERÉS si dijo que lo pagó en cuotas ("en 3 cuotas", "en 6 sin interés" → 3, 6). 0 si fue en un pago o no dijo nada. "monto" es SIEMPRE el total de la compra: "3 cuotas de 20 mil" → monto 60000, cuotas 3. Si aclara que son CON interés: cuotas 0 y poné "N cuotas con interés" en "nota".
- fecha: AAAA-MM-DD. Usá la fecha de hoy que te paso para resolver "ayer", "el sábado", etc. Si no dice, la de hoy.
- SI SE REFIERE A ALGO QUE YA ANOTÓ ("lo mismo que la última vez", "como el otro día", "mi última compra de…", "lo anoté como…"): buscá en ÚLTIMAS FILAS (y si no está, en EJEMPLOS, mirando "última vez") la fila MÁS NUEVA que coincida con lo que describe y copiá su categoria, razon, donde y donde2 TAL CUAL. Si él dice cómo lo anotó ("lo anoté como cables"), eso manda: buscá esa palabra en esos campos. Lo que dice ahora (monto, cuenta, fecha) reemplaza a lo de esa fila.
- NUNCA mezcles campos de combinaciones distintas (ej. categoria de una y razon de otra) ni inventes donde/donde2 si hay un ejemplo o una fila que encaja: copiá la combinación completa. Entre dos que encajan igual, preferí la forma que usó en los últimos meses (mirá "última vez"), no una vieja.
- PERSONAS: si nombra a alguien que está en los ejemplos (o en una línea PERSONA), usá la combinación en la que aparece esa persona para eso mismo (cena con ella → la fila de cena que tiene su nombre), completa. No la pongas en "nota".
- NUNCA dejes donde y donde2 vacíos si en los ejemplos esa categoria y razon siempre los llevan: si no dijo dónde, poné la combinación más usada, avisalo en "dudas" y poné las otras en "opciones".
- NO AGREGUES DETALLES QUE NO DIJO: que la última fila parecida haya sido en un lugar no significa que esta también. Si varias combinaciones comparten categoria, razon y donde y solo cambia donde2 (ej. "Compras" con "Super", "Farmacia", "Verdulería" o "Casa"), usá una específica SOLO si la nombró o si lo que compró lo deja claro (ibuprofeno → farmacia). Si no, usá la general, la que solo repite lo que dijo ("compras de la casa" → Compras / Casa), y poné las específicas en "opciones".
- categoria, razon, donde, donde2, localidad: COPIÁ la forma de escribir de los EJEMPLOS y de las listas que te paso (mismas mayúsculas, mismas palabras, mismas abreviaturas). Si un ejemplo encaja con lo que contó, usá esa misma combinación completa. Solo inventá un valor nuevo si nada de lo conocido encaja, y en ese caso avisalo en "dudas".
- cuenta: tiene que ser una de las CUENTAS conocidas, escrita igual. Interpretá: "mercado pago"/"MP" = la de Mercado Pago; "la visa"/"tarjeta de crédito"/"la tarjeta" = la de crédito; "la tarjeta de mercado pago"/"mercado crédito" = la de Mercado Crédito; "efectivo"/"cash"/"billetes" = Efectivo. Si no dice con qué pagó, usá la cuenta más usada para esa combinación en los ejemplos y mencionalo en "dudas".
- cuenta_destino: solo en Transferencia (la cuenta que recibe; "cuenta" es la que manda). En Gasto e Ingreso, "".
- En Transferencia: categoria y razon "Transferencia", donde y donde2 "".
- localidad: la primera de LOCALIDADES (donde vive) salvo que diga que estaba en otro lado. Usarla por defecto es lo normal: NUNCA lo menciones en "dudas".
- nota: si contó detalles que sirven para saber qué fue exactamente y no entran en los otros campos (qué compró, para qué o para quién, con quién, por qué), resumilos en pocas palabras (máximo 10), en su tono. No repitas lo que ya dicen categoria, razon, donde, cuenta o monto, ni las cuotas o la forma de pago (tienen sus propios campos), ni cosas como "lo mismo que la última vez". "" si no agregó nada. Si pide dejar algo anotado ("anotá que…", "dejá en notas que…"), escribilo completo, aunque pase las 10 palabras.
- revisar: true si pide acordarse, chequear o confirmar algo más adelante, o cuenta algo que TODAVÍA NO PASÓ y hay que verificar ("anotá que hay que ver si me hacen el reintegro", "supuestamente me devuelven el 20%"). En "nota" poné qué hay que revisar, corto y claro ("ver si hicieron el reintegro del 20%"). Un reintegro o devolución que todavía no llegó NO es una fila aparte ni se resta del monto: es solo la nota en la fila del gasto. false en lo demás.
- dudas: en pocas palabras, lo que supusiste o no quedó claro (ej. "no dijo con qué pagó: puse MP"). "" si está todo claro.
- CUANDO NO HAY UNA COMBINACIÓN QUE ENCAJE JUSTO: en la fila poné la combinación CONOCIDA (de los ejemplos o de las últimas filas) más usada que tenga sentido para lo que contó. Solo si ninguna conocida tiene sentido, armá una nueva siguiendo su estilo (categorías y razones de las listas, mismas mayúsculas) y avisalo en "dudas".
- opciones: hasta 3 OTRAS combinaciones (categoria, razon, donde, donde2) que también podrían ser, la más probable primero: primero conocidas que encajen, y si no alcanzan, inventadas en su estilo. Dalas SIEMPRE que lo que contó sea general o pueda anotarse de más de una forma, aunque la fila copie una combinación conocida. Tienen que tener sentido con lo que contó: no pongas otra cosa solo porque comparte una palabra (nafta → luces del auto NO). Deja opciones = [] si nombró algo concreto que encaja con una combinación que usa siempre, o si es Transferencia o préstamo.
- Campos de texto que no correspondan: "" (string vacío).`;

async function usuarioValido(req: Request): Promise<boolean> {
  const url = Deno.env.get('SUPABASE_URL')!;
  const anon = req.headers.get('apikey') || Deno.env.get('SUPABASE_ANON_KEY') || '';
  const r = await fetch(`${url}/auth/v1/user`, { headers: { apikey: anon, Authorization: req.headers.get('Authorization') || '' } });
  if (!r.ok) return false;
  const u = await r.json();
  return !!u?.id;
}

// Cuenta el uso en la base (y ahí se revisa que seas el dueño). Si no puede contar, no se llama a la IA.
async function quedanUsos(req: Request): Promise<string> {
  const url = Deno.env.get('SUPABASE_URL')!;
  const anon = req.headers.get('apikey') || Deno.env.get('SUPABASE_ANON_KEY') || '';
  const r = await fetch(`${url}/rest/v1/rpc/fin_usar_ia`, {
    method: 'POST',
    headers: { apikey: anon, Authorization: req.headers.get('Authorization') || '', 'Content-Type': 'application/json' },
    body: JSON.stringify({ max_dia: +(Deno.env.get('IA_MAX_DIA') || 40), max_mes: +(Deno.env.get('IA_MAX_MES') || 200) }),
  });
  if (!r.ok) return 'error';
  return String(await r.json());
}

// Dólares por millón de tokens [entrada, entrada en caché, salida] (developers.openai.com/api/docs/pricing). Al cambiar de modelo, agregarlo acá
const PRECIOS: Record<string, [number, number, number]> = { 'gpt-6-luna': [0.10, 0.01, 0.50] };
async function anotarCosto(req: Request, modelo: string, u: any) {
  const p = PRECIOS[modelo];
  if (!p || !u) return;
  const ent = +u.prompt_tokens || 0, cache = Math.min(ent, +u.prompt_tokens_details?.cached_tokens || 0), sal = +u.completion_tokens || 0;
  const usd = ((ent - cache) * p[0] + cache * p[1] + sal * p[2]) / 1e6;
  try {
    const r = await fetch(`${Deno.env.get('SUPABASE_URL')}/rest/v1/rpc/fin_ia_costo`, {
      method: 'POST',
      headers: { apikey: req.headers.get('apikey') || Deno.env.get('SUPABASE_ANON_KEY') || '', Authorization: req.headers.get('Authorization') || '', 'Content-Type': 'application/json' },
      body: JSON.stringify({ p_tokens: ent + sal, p_usd: usd }),
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) console.warn('fin_ia_costo', r.status);
  } catch (e) { console.warn('fin_ia_costo', e); }   // si no se puede anotar, las filas salen igual
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'Usá POST' }, 405);
  try {
    if (!(await usuarioValido(req))) return json({ error: 'No autorizado' }, 401);
    const key = Deno.env.get('OPENAI_API_KEY');
    if (!key) return json({ error: 'Falta cargar la clave de OpenAI (secreto OPENAI_API_KEY) en Supabase.' }, 500);

    const body = await req.json().catch(() => ({}));
    const texto = String(body.texto || '').trim().slice(0, 4000);
    const hoy = /^\d{4}-\d{2}-\d{2}$/.test(String(body.hoy)) ? String(body.hoy) : new Date().toISOString().slice(0, 10);
    const contexto = String(body.contexto || '').slice(0, 20000);
    if (!texto) return json({ error: 'Escribí o dictá qué gastaste.' }, 400);

    const uso = await quedanUsos(req);
    if (uso === 'no_autorizado' || uso === 'sin_usuario') return json({ error: 'No autorizado' }, 403);
    if (uso === 'dia') return json({ error: 'Llegaste al máximo de cargas con IA por hoy. Podés cargarlo a mano.' }, 429);
    if (uso === 'mes') return json({ error: 'Llegaste al máximo de cargas con IA de este mes. Podés cargarlo a mano.' }, 429);
    if (uso !== 'ok') return json({ error: 'No se pudo verificar el límite de uso. Probá de nuevo en un rato.' }, 503);

    const modelo = Deno.env.get('OPENAI_MODEL') || 'gpt-6-luna';
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelo,
        reasoning_effort: ESFUERZOS.includes(body.esfuerzo) ? body.esfuerzo : (Deno.env.get('OPENAI_ESFUERZO') || 'medium'),
        messages: [
          { role: 'system', content: SISTEMA },
          { role: 'user', content: `Fecha de hoy: ${hoy}\n\n${contexto}\n\nLo que contó:\n${texto}` },
        ],
        response_format: { type: 'json_schema', json_schema: { name: 'filas', strict: true, schema: SCHEMA } },
      }),
    });
    const j = await r.json();
    if (!r.ok) return json({ error: 'La IA no respondió: ' + (j?.error?.message || r.status) }, 502);
    await anotarCosto(req, modelo, j.usage);
    const msg = j.choices?.[0]?.message;
    if (msg?.refusal) return json({ error: 'La IA no quiso completar esto: ' + msg.refusal }, 422);
    let datos;
    try { datos = JSON.parse(msg?.content || ''); } catch { return json({ error: 'La IA devolvió algo que no se pudo leer. Probá de nuevo.' }, 502); }
    return json({ filas: Array.isArray(datos?.filas) ? datos.filas.slice(0, 20) : [] });
  } catch (e) {
    return json({ error: 'Error en el servidor: ' + ((e as Error).message || e) }, 500);
  }
});
