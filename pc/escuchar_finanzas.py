"""Mis Finanzas — sincronización automática (corre en segundo plano en la compu).

- Se queda conectado a Supabase Realtime esperando el aviso "hay algo nuevo" (sin datos), que la base
  manda cuando el celular guarda un movimiento. La conexión la abre la compu: nadie entra a la compu.
- Al recibirlo, pasa lo pendiente a Finanzas.xlsm (con copia en Respaldos, igual que el .bat).
  Si el Excel está abierto, avisa con una notificación y lo pasa apenas lo cerrás.
- Cuando guardás el Excel, sube a la app las filas recientes y el catálogo.
- Por si se corta la conexión, igual revisa cada 15 minutos.
- Le cuenta a la app si está conectado y si algo falló. Registro en sincronizacion.log.

Uso: pythonw escuchar_finanzas.py   (lo arranca Windows al iniciar sesión)
"""
import asyncio, contextlib, ctypes, datetime as dt, glob, io, json, logging, logging.handlers, os, re, shutil, subprocess, sys, tempfile, time

AQUI = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, AQUI)

# pythonw no tiene consola: todo lo que se imprime va al registro
LOG = logging.getLogger('finanzas')
_h = logging.handlers.RotatingFileHandler(os.path.join(AQUI, 'sincronizacion.log'), maxBytes=500_000, backupCount=2, encoding='utf-8')
_h.setFormatter(logging.Formatter('%(asctime)s  %(message)s', '%Y-%m-%d %H:%M:%S'))
LOG.addHandler(_h); LOG.setLevel(logging.INFO)
if sys.stdout is None or not hasattr(sys.stdout, 'write'):
    sys.stdout = sys.stderr = io.StringIO()

import sincronizar_finanzas as S   # noqa: E402  (config, token, pasar_al_excel, subir_catalogo)
import websockets                  # noqa: E402

TOPIC = S.CFG.get('aviso_topic', '')
REVISAR_CADA = 15 * 60      # por si se cortó la conexión
MIRAR_EXCEL_CADA = 20       # segundos, para ver si lo guardaste o lo cerraste
HEARTBEAT = 25
DIAS_RESPALDO = 30
NO_VENTANA = 0x08000000

SIN_RED = re.compile(r'getaddrinfo|11001|timed out|10060|10065|10051|Network is unreachable|Temporary failure', re.I)
ESTADO = {'pendientes': 0, 'esperando_excel': False, 'error': '', 'ultima': '', 'conectado': False}


def un_solo_programa():
    ctypes.windll.kernel32.CreateMutexW(None, False, 'Local\\MisFinanzasEscucha')
    if ctypes.windll.kernel32.GetLastError() == 183:   # ya hay uno corriendo
        sys.exit(0)


def notificar(titulo, texto):
    """Notificación de Windows (los textos van por variables de entorno, no dentro del comando)."""
    ps = ("[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] > $null;"
          "$x=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02);"
          "$t=$x.GetElementsByTagName('text'); $t.Item(0).AppendChild($x.CreateTextNode($env:FIN_T1)) > $null;"
          "$t.Item(1).AppendChild($x.CreateTextNode($env:FIN_T2)) > $null;"
          "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))")
    try:
        subprocess.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', ps], timeout=30, creationflags=NO_VENTANA,
                       env={**os.environ, 'FIN_T1': titulo, 'FIN_T2': texto}, capture_output=True)
    except Exception as e:
        LOG.info('No pude mostrar la notificación: %s', e)


def correr(funcion, *args):
    """Corre una función del sincronizador capturando lo que imprime y sus errores (usan SystemExit)."""
    salida = io.StringIO()
    try:
        with contextlib.redirect_stdout(salida):
            r = funcion(*args)
        return True, r, salida.getvalue().strip()
    except BaseException as e:   # noqa: B902  SystemExit = error con mensaje claro
        if isinstance(e, KeyboardInterrupt):
            raise
        msg = str(e) or e.__class__.__name__
        return False, None, (salida.getvalue() + '\n' + msg).strip()


def avisar_estado():
    ok, _, msg = correr(lambda: S.rpc('fin_pc_estado', token=S.TOKEN, estado=dict(ESTADO)))
    if not ok:
        LOG.info('No pude avisar el estado: %s', msg[-300:])


def limpiar_respaldos():
    viejos = sorted(glob.glob(os.path.join(S.CARPETA, 'Respaldos', 'Finanzas_antes_app_*.xlsm')), key=os.path.getmtime)
    limite = time.time() - DIAS_RESPALDO * 86400
    for p in viejos[:-5]:   # siempre quedan los 5 últimos
        if os.path.getmtime(p) < limite:
            with contextlib.suppress(OSError):
                os.remove(p)


class Sync:
    def __init__(self):
        self.mtime_subido = None      # versión del Excel que ya está en la app
        self.mtime_visto = None
        self.avisado_excel = 0        # cuántos pendientes ya avisé que esperan el Excel cerrado

    def subir_catalogo(self):
        """Sube catálogo + filas recientes leyendo una copia (funciona aunque el Excel esté abierto)."""
        mtime = os.path.getmtime(S.XLSM)
        tmp = tempfile.mkdtemp(prefix='finanzas_cat_')
        try:
            copia = os.path.join(tmp, 'Finanzas.xlsm')
            shutil.copy2(S.XLSM, copia)
            ok, _, msg = correr(S.subir_catalogo, copia)
        except OSError as e:
            ok, msg = False, 'No pude copiar el Excel: %s' % e
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        LOG.info(msg)
        if ok:
            self.mtime_subido = mtime
        return ok, msg

    def revisar(self, motivo):
        """Pasa lo pendiente al Excel si se puede. Devuelve True si hizo algo."""
        ok, movs, msg = correr(lambda: S.rpc('fin_pc_bajar', token=S.TOKEN) or [])
        if not ok and SIN_RED.search(msg):
            # Al despertar la compu el internet tarda unos segundos: no es un error, reintento
            for espera in (15, 45):
                LOG.info('Sin internet todavía (%s). Reintento en %d s.', motivo, espera)
                time.sleep(espera)
                ok, movs, msg = correr(lambda: S.rpc('fin_pc_bajar', token=S.TOKEN) or [])
                if ok or not SIN_RED.search(msg):
                    break
            if not ok and SIN_RED.search(msg):
                return False   # sin internet: no lo muestro como error, la próxima revisión lo intenta de nuevo
        if not ok:
            ESTADO['error'] = msg[-300:]
            self.error_consulta = True
            LOG.info('Error al consultar (%s): %s', motivo, msg)
            return False
        if getattr(self, 'error_consulta', False):
            ESTADO['error'] = ''   # se pudo consultar: el error anterior al consultar ya no vale
            self.error_consulta = False
        ESTADO['pendientes'] = len(movs)
        if not movs:
            ESTADO['esperando_excel'] = False
            self.avisado_excel = 0
            return False
        if S.excel_abierto(S.XLSM):
            ESTADO['esperando_excel'] = True
            if len(movs) > self.avisado_excel:
                LOG.info('%d pendiente(s), pero Finanzas.xlsm está abierto: espero a que lo cierres.', len(movs))
                notificar('Mis Finanzas', 'Tenés %d movimiento(s) del celular. Cerrá Finanzas.xlsm y los paso solo.' % len(movs))
                self.avisado_excel = len(movs)
            return False
        ESTADO['esperando_excel'] = False
        ok, n, msg = correr(S.pasar_al_excel)
        LOG.info('(%s) %s', motivo, msg)
        if not ok or n is None:
            ESTADO['error'] = msg.splitlines()[-1][:300] if msg else 'Error al pasar al Excel'
            notificar('Mis Finanzas: no pude pasar al Excel', ESTADO['error'])
            return True
        self.avisado_excel = 0
        ESTADO.update(error='', pendientes=0, ultima=dt.datetime.now().isoformat(timespec='seconds'))
        notificar('Mis Finanzas', '✅ Pasé %d fila(s) del celular a Finanzas.xlsm.' % n)
        limpiar_respaldos()
        self.subir_catalogo()
        return True

    def mirar_excel(self):
        """Si guardaste el Excel (y ya no cambia), sube lo nuevo a la app. Si lo cerraste y había pendientes, los pasa."""
        try:
            mtime = os.path.getmtime(S.XLSM)
        except OSError:
            return
        if ESTADO['esperando_excel'] and not S.excel_abierto(S.XLSM):
            self.revisar('cerraste el Excel')
            return
        estable = mtime == self.mtime_visto
        self.mtime_visto = mtime
        if estable and mtime != self.mtime_subido:
            ok, msg = self.subir_catalogo()
            ESTADO['error'] = '' if ok else msg.splitlines()[-1][:300]
            avisar_estado()


async def escuchar(nuevo: asyncio.Event):
    """Conexión a Supabase Realtime. Se reconecta sola si se corta."""
    base = S.CFG['supabase_url'].rstrip('/').replace('https://', 'wss://')
    url = '%s/realtime/v1/websocket?apikey=%s&vsn=1.0.0' % (base, S.CFG['anon_key'])
    espera = 5
    while True:
        try:
            async with websockets.connect(url, ping_interval=None, open_timeout=20) as ws:
                await ws.send(json.dumps({'topic': 'realtime:' + TOPIC, 'event': 'phx_join', 'ref': '1',
                                          'payload': {'config': {'broadcast': {'self': False}, 'presence': {'key': ''}, 'private': False}}}))
                ref = 1

                async def latido():
                    nonlocal ref
                    while True:
                        await asyncio.sleep(HEARTBEAT)
                        ref += 1
                        await ws.send(json.dumps({'topic': 'phoenix', 'event': 'heartbeat', 'payload': {}, 'ref': str(ref)}))

                tarea = asyncio.create_task(latido())
                try:
                    async for crudo in ws:
                        m = json.loads(crudo)
                        if m.get('event') == 'phx_reply' and m.get('ref') == '1':
                            ok = m.get('payload', {}).get('status') == 'ok'
                            ESTADO['conectado'] = ok
                            LOG.info('Conectado a Supabase Realtime.' if ok else 'Supabase rechazó la conexión: %s' % m.get('payload'))
                            if ok:
                                espera = 5
                                nuevo.set()   # al (re)conectar, revisar por si llegó algo mientras tanto
                        elif m.get('event') == 'broadcast' and m.get('payload', {}).get('event') == 'nuevo':
                            nuevo.set()
                        elif m.get('event') == 'phx_error':
                            raise ConnectionError('Realtime: %s' % m.get('payload'))
                finally:
                    tarea.cancel()
        except Exception as e:   # sin internet, compu suspendida, etc.
            ESTADO['conectado'] = False
            LOG.info('Conexión cortada (%s). Reintento en %d s.', e.__class__.__name__, espera)
        await asyncio.sleep(espera)
        espera = min(espera * 2, 300)


async def trabajar(nuevo: asyncio.Event, sync: Sync):
    ultima_revision = 0.0
    ultimo_estado = 0.0
    while True:
        try:
            await asyncio.wait_for(nuevo.wait(), timeout=MIRAR_EXCEL_CADA)
            motivo = 'aviso del celular'
        except asyncio.TimeoutError:
            motivo = None
        ahora = time.monotonic()
        if motivo:
            await asyncio.sleep(3)   # junta varios avisos seguidos (guardar varias filas)
            nuevo.clear()
        elif ahora - ultima_revision > REVISAR_CADA:
            motivo = 'revisión periódica'
        if motivo:
            ultima_revision = ahora
            await asyncio.to_thread(sync.revisar, motivo)
        else:
            await asyncio.to_thread(sync.mirar_excel)
        if motivo or ahora - ultimo_estado > REVISAR_CADA:
            ultimo_estado = ahora
            await asyncio.to_thread(avisar_estado)


async def principal():
    if not TOPIC:
        raise SystemExit('Falta "aviso_topic" en config_pc.json')
    LOG.info('--- Arranca la sincronización automática ---')
    sync = Sync()
    # Al arrancar: pasar lo que haya quedado pendiente y dejar la app al día
    await asyncio.to_thread(sync.revisar, 'al arrancar')
    if sync.mtime_subido is None:
        await asyncio.to_thread(sync.subir_catalogo)
    sync.mtime_visto = sync.mtime_subido
    await asyncio.to_thread(avisar_estado)
    nuevo = asyncio.Event()
    await asyncio.gather(escuchar(nuevo), trabajar(nuevo, sync))


if __name__ == '__main__':
    un_solo_programa()
    try:
        asyncio.run(principal())
    except BaseException as e:
        LOG.exception('Se detuvo: %s', e)
        raise
