"""Mis Finanzas — sincronizar la app del celular con Finanzas.xlsm (corre en la compu).

1. Baja de Supabase los movimientos pendientes que cargaste en el celular.
2. Los inserta en la hoja Gastos con Cruce/insertar/insertar_filas.py (el mismo que usan las
   actualizaciones), después de guardar una copia en Respaldos/. Si el Excel está abierto, no toca nada.
3. Los marca como "pasados" en la nube (allá se borran a los 7 días).
4. Sube el catálogo de cómo anotás (combinaciones de tipo/categoría/razón/dónde/cuenta, con el último monto de cada una para los atajos; a la IA no van montos)
   para que la IA del celular escriba igual que vos.

Uso:  python sincronizar_finanzas.py [--probar] [--solo-catalogo]
  --probar        muestra lo que haría, sin escribir el Excel ni tocar la nube
  --solo-catalogo solo sube el catálogo

Configuración (fuera del repo): config_pc.json al lado de este archivo, con
  {"carpeta": "C:/.../Inversion", "supabase_url": "...", "anon_key": "...", "token_archivo": "C:/Users/<vos>/.mis_finanzas/token.txt"}
"""
import sys, os, json, csv, shutil, subprocess, datetime as dt, urllib.request, urllib.error, collections, tempfile

AQUI = os.path.dirname(os.path.abspath(__file__))
PROBAR = '--probar' in sys.argv
SOLO_CAT = '--solo-catalogo' in sys.argv
try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:
    pass

CFG = json.load(open(os.path.join(AQUI, 'config_pc.json'), encoding='utf-8'))
CARPETA = CFG['carpeta']
XLSM = os.path.join(CARPETA, 'Finanzas.xlsm')
INSERTAR = os.path.join(CARPETA, 'Cruce', 'insertar', 'insertar_filas.py')
TOKEN = open(os.path.expanduser(CFG['token_archivo']), encoding='utf-8').read().strip()
ORIGEN = 'App Mis Finanzas'
COLOR_APP = 'DDEBF7'   # celeste clarito: fecha de lo que pasa la app (el verde es de lo que carga Claude)
TIPOS = ('Gasto', 'Ingreso', 'Transferencia')


def rpc(nombre, **params):
    req = urllib.request.Request(
        CFG['supabase_url'].rstrip('/') + '/rest/v1/rpc/' + nombre,
        data=json.dumps(params).encode('utf-8'), method='POST',
        headers={'apikey': CFG['anon_key'], 'Authorization': 'Bearer ' + CFG['anon_key'], 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return json.loads(r.read().decode('utf-8') or 'null')
    except urllib.error.HTTPError as e:
        raise SystemExit('Supabase respondió %s en %s: %s' % (e.code, nombre, e.read().decode('utf-8', 'replace')[:300]))


def excel_abierto(path):
    # Excel bloquea el archivo para escritura mientras está abierto (el ~$ a veces queda viejo, no sirve)
    try:
        with open(path, 'r+b'):
            return False
    except PermissionError:
        return True


def leer_libro(path):
    import openpyxl, warnings
    warnings.simplefilter('ignore')
    return openpyxl.load_workbook(path, read_only=True, data_only=True)


def leer_automaticos(wb):
    """Hoja Automáticos: lo que Claude carga solo (no hace falta anotarlo a mano)."""
    if 'Automáticos' not in wb.sheetnames:
        return []
    out, cols = [], None
    for r in wb['Automáticos'].iter_rows(max_col=10, values_only=True):
        r = ['' if v is None else str(v).strip() for v in r]
        if cols is None:
            if 'Tipo' in r and 'Categoría' in r:
                cols = {k: r.index(k) for k in ('Qué', 'Tipo', 'Categoría', 'Razón', 'Dónde', 'Dónde 2', 'Cuenta') if k in r}
            continue
        if not r[cols['Tipo']] or r[cols['Tipo']] not in TIPOS:
            continue
        partes = lambda v: [x.strip() for x in v.replace('→', '/').split('/') if x.strip() and not x.strip().startswith('(')]
        col = lambda k: r[cols[k]] if k in cols else ''
        out.append(dict(que=col('Qué'), t=col('Tipo'), c=col('Categoría'), r=partes(col('Razón')),
                        d=partes(col('Dónde')), d2=partes(col('Dónde 2')), cta=partes(col('Cuenta'))))
    return out


def es_automatico(autos, t, c, r, d, d2):
    # Sin mirar la cuenta: si lo carga Claude, no va en los atajos con ninguna cuenta
    ok = lambda v, lista: not lista or v in lista
    return any(a['t'] == t and a['c'] == c and ok(r, a['r']) and ok(d, a['d']) and ok(d2, a['d2']) for a in autos)


def filas_gastos(wb, max_col=12):
    ws = wb['Gastos']
    out = []
    for r in ws.iter_rows(min_row=3, max_col=max_col, values_only=True):
        if r[0] is None:
            continue
        out.append(r)
    return out


def cotizacion_blue(wb, fecha):
    """Igual que la columna TC Blue: en la hoja Dolares, la fila siguiente a la primera de esa fecha, columna C.
    Si ese día no hay, la última fecha anterior."""
    ws = wb['Dolares']
    filas = list(ws.iter_rows(min_row=2, max_col=4, values_only=True))
    mejor = None
    for i, r in enumerate(filas):
        d = r[3]
        if isinstance(d, dt.datetime):
            d = d.date()
        if not isinstance(d, dt.date) or d > fecha or i + 1 >= len(filas):
            continue
        sig = filas[i + 1]
        if isinstance(sig[2], (int, float)) and (mejor is None or d > mejor[0]):
            mejor = (d, sig[2])
    if not mejor:
        raise SystemExit('No encontré cotización del dólar para %s en la hoja Dolares.' % fecha)
    return mejor[1]


def num(v):
    s = ('%.2f' % v).rstrip('0').rstrip('.')
    return s


def armar_csv(movs, wb):
    filas = []
    for m in movs:
        monto = float(m['monto'])
        fecha = dt.date.fromisoformat(m['fecha'])
        if m['moneda'] == 'USD':
            tc = cotizacion_blue(wb, fecha)
            ars = lambda signo: '=%s%s*%s' % ('-' if signo < 0 else '', num(monto), num(tc))
        else:
            ars = lambda signo: num(signo * monto)
        nota = ' '.join((m.get('nota') or '').split())
        if m.get('revisar'):   # para revisar más adelante: la app lo muestra hasta que borres la palabra REVISAR en el Excel
            nota = 'REVISAR: ' + nota if nota else 'REVISAR'
        cuotas = int(m.get('cuotas') or 0)
        base = dict(fecha=m['fecha'], tipo=m['tipo'], localidad=m.get('localidad') or '', origen=ORIGEN,
                    cuotas=str(cuotas) if cuotas > 1 else '', notas=nota,
                    dictado=' '.join((m.get('dictado') or '').split()))   # lo que le contó a la IA, tal cual
        if m['tipo'] == 'Transferencia':
            if not m.get('cuenta_destino'):
                raise SystemExit('La transferencia del %s por %s no tiene cuenta de destino. Corregila en la app.' % (m['fecha'], num(monto)))
            for cuenta, signo in ((m['cuenta'], 1), (m['cuenta_destino'], -1)):
                filas.append(dict(base, categoria='Transferencia', razon='Transferencia', donde='', donde2='', ars=ars(signo), cuenta=cuenta))
        else:
            # Ingreso y devolución de un gasto van en negativo (la devolución es la misma fila del gasto).
            # Préstamos: Ingreso · Préstamo · Persona, positivo si salió plata (sale) y negativo si entró
            signo = -1 if (m['tipo'] == 'Ingreso' and not m.get('sale')) or m.get('devolucion') else 1
            filas.append(dict(base, categoria=m['categoria'], razon=m['razon'], donde=m['donde'], donde2=m['donde2'], ars=ars(signo), cuenta=m['cuenta']))
    return filas


def pasar_al_excel():
    movs = rpc('fin_pc_bajar', token=TOKEN) or []
    if not movs:
        print('No hay movimientos nuevos del celular.')
        return 0
    print('Del celular: %d movimiento(s).' % len(movs))
    if excel_abierto(XLSM):
        print('⚠️  Finanzas.xlsm está abierto en Excel: cerralo y volvé a correr esto. No se tocó nada (los movimientos siguen esperando en la nube).')
        return None
    mtime = os.path.getmtime(XLSM)
    wb = leer_libro(XLSM)
    antes = len(filas_gastos(wb))
    filas = armar_csv(movs, wb)
    wb.close()
    for f in filas:
        print('  %s  %-13s %-14s %-14s %-14s %-12s %12s  %s' % (f['fecha'], f['tipo'], f['categoria'][:14], f['razon'][:14], (f['donde'] or '')[:14], f['cuenta'][:12], f['ars'], ' · '.join(x for x in (f['cuotas'] and f['cuotas'] + ' cuotas', f['notas']) if x)))
    if PROBAR:
        print('(modo prueba: no se escribió nada)')
        return 0

    tmp = tempfile.mkdtemp(prefix='finanzas_')
    csv_path = os.path.join(tmp, 'filas.csv')
    salida = os.path.join(tmp, 'Finanzas_nuevo.xlsm')
    cols = ['fecha', 'tipo', 'categoria', 'razon', 'donde', 'donde2', 'localidad', 'ars', 'cuenta', 'origen', 'cuotas', 'notas', 'dictado']
    with open(csv_path, 'w', encoding='utf8', newline='') as fh:
        w = csv.DictWriter(fh, cols, delimiter=';')
        w.writeheader()
        w.writerows(filas)
    r = subprocess.run([sys.executable, INSERTAR, XLSM, csv_path, salida, '--color=' + COLOR_APP], capture_output=True, text=True, encoding='utf-8', errors='replace')
    if r.returncode != 0 or not os.path.exists(salida):
        raise SystemExit('Falló insertar_filas.py, no se tocó el Excel:\n' + (r.stderr or r.stdout)[-1500:])

    # Control: las filas viejas siguen y aparecen exactamente las nuevas
    wb2 = leer_libro(salida)
    despues = filas_gastos(wb2)
    wb2.close()
    if len(despues) != antes + len(filas):
        raise SystemExit('Control fallido (%d filas antes, %d después, esperaba +%d). No se tocó el Excel. Archivo de prueba: %s' % (antes, len(despues), len(filas), salida))

    if excel_abierto(XLSM) or os.path.getmtime(XLSM) != mtime:
        raise SystemExit('Finanzas.xlsm cambió o se abrió mientras tanto. No se tocó; volvé a correr esto.')
    respaldo = os.path.join(CARPETA, 'Respaldos', 'Finanzas_antes_app_%s.xlsm' % dt.datetime.now().strftime('%Y-%m-%d_%H%M'))
    shutil.copy2(XLSM, respaldo)
    shutil.copyfile(salida, XLSM)
    shutil.rmtree(tmp, ignore_errors=True)
    n = rpc('fin_pc_marcar', token=TOKEN, ids=[m['id'] for m in movs])
    print('✅ %d fila(s) agregadas a Finanzas.xlsm (%d movimiento(s) marcados como pasados). Copia previa: %s' % (len(filas), n, os.path.basename(respaldo)))
    return len(filas)


DIAS_RECIENTES = 45
MAX_COL = 45   # alcanza hasta las columnas nuevas del final (Cuotas sin interés, Notas)


def columnas(wb):
    """Posición de cada título de la fila 2 de Gastos."""
    tit = next(wb['Gastos'].iter_rows(min_row=2, max_row=2, max_col=MAX_COL, values_only=True))
    return {str(t).strip(): i for i, t in enumerate(tit) if t}


def para_revisar(filas, cols):
    """Filas con la nota "REVISAR…" (de cualquier fecha). Ingresos, solo los de la app."""
    i = cols.get('Notas')
    if i is None:
        return []
    out = []
    for r in filas:
        nota = str(r[i] or '').strip() if len(r) > i else ''
        if not nota.upper().startswith('REVISAR') or not isinstance(r[0], dt.datetime):
            continue
        if str(r[2] or '').strip() == 'Ingreso' and not str(r[33] or '').startswith(ORIGEN):
            continue
        ars = r[8] if isinstance(r[8], (int, float)) else None
        out.append(dict(f=r[0].date().isoformat(), t=str(r[2] or ''), c=str(r[3] or ''), r=str(r[4] or ''), d=str(r[5] or ''),
                        d2=str(r[6] or ''), cta=str(r[11] or ''), ars=round(ars, 2) if ars is not None else None,
                        nt=nota[7:].lstrip(' :·-')[:300]))
    return sorted(out, key=lambda x: x['f'], reverse=True)[:50]


def frases(filas, cols, tope=200):
    """Lo que se le contó a la IA (columna Dictado) y cómo quedó anotado al final, sin montos. Las últimas `tope` frases."""
    i = cols.get('Dictado')
    if i is None:
        return []
    out = {}
    for r in filas:
        dic = ' '.join(str(r[i] or '').split()) if len(r) > i else ''
        if not dic or not isinstance(r[0], dt.datetime):
            continue
        ars = r[8] if isinstance(r[8], (int, float)) else 0
        g = out.setdefault(dic, dict(x=dic[:240], f=r[0].date().isoformat(), y=[]))
        g['f'] = max(g['f'], r[0].date().isoformat())
        y = [str(r[k] or '').strip() for k in (2, 3, 4, 5, 6, 11)] + [1 if ars < 0 else 0]
        if y not in g['y'] and len(g['y']) < 6:
            g['y'].append(y)
    return sorted(out.values(), key=lambda g: g['f'], reverse=True)[:tope]


def recientes(filas, hoy, cols=None):
    """Las filas del Excel de los últimos 45 días, para ver en la app qué ya está cargado (sin ingresos, salvo los de la app)."""
    desde = hoy - dt.timedelta(days=DIAS_RECIENTES)
    txt = lambda v: '' if v is None else str(v).strip()
    out = []
    for r in filas:
        f = r[0].date() if isinstance(r[0], dt.datetime) else None
        if not f or f < desde or f > hoy + dt.timedelta(days=1):
            continue
        ars = r[8] if isinstance(r[8], (int, float)) else None
        usd = r[9] if isinstance(r[9], (int, float)) and r[9] else None
        if ars is None and usd is None:
            continue
        origen = txt(r[33]) if len(r) > 33 else ''
        extra = lambda c: r[cols[c]] if cols and c in cols and len(r) > cols[c] else None
        quien = 'app' if origen.startswith('App Mis Finanzas') else 'claude' if origen.startswith('Claude') else ''
        if txt(r[2]) == 'Ingreso' and quien != 'app':
            continue   # los ingresos no se suben, salvo los que cargaste desde la app
        out.append(dict(f=f.isoformat(), t=txt(r[2]), c=txt(r[3]), r=txt(r[4]), d=txt(r[5]), d2=txt(r[6]), cta=txt(r[11]),
                        ars=round(ars, 2) if ars is not None else None, usd=round(usd, 2) if usd is not None else None, q=quien))
        cu, nt = extra('Cuotas sin interés'), txt(extra('Notas'))[:300]
        if isinstance(cu, (int, float)) and cu > 1:
            out[-1]['cu'] = int(cu)
        if nt:
            out[-1]['nt'] = nt
    return out


def gasto_diario(filas, hoy, meses=3):
    """Gasto neto (ARS) de cada día de los meses anteriores: sirve para proyectar cómo termina el mes.
    Solo tipo Gasto (las devoluciones restan). Sin ingresos ni transferencias.
    Lo que carga Claude (suscripciones, peajes…) va aparte, como total del mes: entra recién cuando se actualiza el Excel."""
    out = {}
    y, m = hoy.year, hoy.month
    claves = []
    for _ in range(meses):
        m -= 1
        if m == 0:
            y, m = y - 1, 12
        claves.append('%04d-%02d' % (y, m))
    for k in claves:
        yy, mm = map(int, k.split('-'))
        dias = ((dt.date(yy + (mm == 12), mm % 12 + 1, 1)) - dt.date(yy, mm, 1)).days
        out[k] = [0.0] * dias
    claude = dict.fromkeys(out, 0.0)
    for r in filas:
        f = r[0].date() if isinstance(r[0], dt.datetime) else None
        if not f or (str(r[2] or '').strip() != 'Gasto'):
            continue
        k = '%04d-%02d' % (f.year, f.month)
        if k in out and isinstance(r[8], (int, float)):
            if len(r) > 33 and str(r[33] or '').startswith('Claude'):
                claude[k] += r[8]
            else:
                out[k][f.day - 1] += r[8]
    return {k: {'dias': [round(v, 2) for v in vs], 'claude': round(claude[k], 2)} for k, vs in out.items()}


def subir_catalogo(path=None):
    """path: leer otra copia del Excel (sirve para leerlo aunque esté abierto)."""
    wb = leer_libro(path or XLSM)
    filas = filas_gastos(wb, max_col=MAX_COL)
    cols = columnas(wb)
    autos = leer_automaticos(wb)
    wb.close()
    hoy = dt.date.today()
    desde = hoy - dt.timedelta(days=730)
    combos = collections.OrderedDict()
    cuentas = collections.Counter()
    localidades = collections.Counter()
    txt = lambda v: '' if v is None else str(v).strip()
    for r in filas:
        f = r[0].date() if isinstance(r[0], dt.datetime) else None
        tipo = txt(r[2])
        if not f or f < desde or tipo not in TIPOS:
            continue
        cuenta = txt(r[11])
        if f >= hoy - dt.timedelta(days=365) and cuenta:
            cuentas[cuenta] += 1
        if txt(r[7]):
            localidades[txt(r[7])] += 1
        ars = r[8]
        dev = int(tipo == 'Gasto' and ((isinstance(ars, (int, float)) and ars < 0) or (isinstance(ars, str) and ars.replace(' ', '').startswith('=-'))))
        k = (tipo, txt(r[3]), txt(r[4]), txt(r[5]), txt(r[6]), txt(r[7]), cuenta, dev)
        c = combos.get(k) or {'n': 0, 'u': ''}
        c['n'] += 1
        if f.isoformat() >= c['u']:
            # Monto de la última vez (para que el atajo venga con ese valor)
            usd = r[9] if isinstance(r[9], (int, float)) and r[9] else None
            val = usd if usd is not None else (ars if isinstance(ars, (int, float)) else None)
            if val is not None and tipo != 'Ingreso':   # de los ingresos no se sube el monto
                c['m'], c['mon'] = round(abs(val), 2), 'USD' if usd is not None else 'ARS'
        c['u'] = max(c['u'], f.isoformat())
        combos[k] = c
    # Lo más usado y lo más reciente primero; tope para que no pese
    lista = sorted(combos.items(), key=lambda kv: (-(kv[1]['n'] + (3 if kv[1]['u'] >= (hoy - dt.timedelta(days=90)).isoformat() else 0)), kv[1]['u']), reverse=False)
    lista = lista[:900]
    datos = {
        'version': 1,
        'tipos': list(TIPOS),
        'cuentas': [c for c, _ in cuentas.most_common()],
        'localidades': [l for l, _ in localidades.most_common(20)],
        'combos': [dict(t=k[0], c=k[1], r=k[2], d=k[3], d2=k[4], l=k[5], cta=k[6], dev=k[7], auto=int(not k[7] and es_automatico(autos, k[0], k[1], k[2], k[3], k[4])), n=v['n'], u=v['u'], m=v.get('m'), mon=v.get('mon', 'ARS')) for k, v in lista],
        'automaticos': [a['que'] for a in autos],
        'recientes': recientes(filas, hoy, cols),
        'revisar': para_revisar(filas, cols),
        'diario': gasto_diario(filas, hoy),
        'frases': frases(filas, cols),
        'apodos': CFG.get('apodos', {}),   # {"Como lo escribe en la planilla": ["Como lo dice", …]}, en config_pc.json
    }
    if PROBAR:
        print('Catálogo (prueba): %d combinaciones, %d cuentas. No se subió.' % (len(datos['combos']), len(datos['cuentas'])))
        print('Automáticos fuera de los atajos:', sorted({'%s · %s · %s' % (c['c'], c['r'], c['cta']) for c in datos['combos'] if c['auto']}))
        return
    rpc('fin_pc_catalogo', token=TOKEN, datos=datos)
    print('Catálogo actualizado en la nube: %d combinaciones, %d cuentas, %d automáticos fuera de los atajos, %d filas del último mes y medio para ver en la app.' % (len(datos['combos']), len(datos['cuentas']), sum(c['auto'] for c in datos['combos']), len(datos['recientes'])))


if __name__ == '__main__':
    if not SOLO_CAT:
        if pasar_al_excel() is None:
            sys.exit(2)
    subir_catalogo()
