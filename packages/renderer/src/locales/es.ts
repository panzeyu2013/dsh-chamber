export const es = {
  'action.retry': 'Reintentar',
  'action.switchServer': 'Cambiar a otro servidor:',
  'boot.loading': 'Cargando {label}…',
  'boot.loadingHint': 'La interfaz completa se carga al abrir por primera vez',
  'boot.deferred': '{label} no está conectado',
  'boot.deferredHint': 'Conecta este origen y vuelve a abrir la sesión.',
  'boot.linkDown': 'Enlace de {label} no disponible',
  'boot.linkDownHint':
    'La conexión con este origen está interrumpida. Las solicitudes nuevas fallan de inmediato y se reintenta automáticamente al restablecerse la red.',
  'boot.elapsed': 'Esperando {seconds} s',
  'boot.stuckHint': 'Aún no está listo. Puedes esperar o salir de este origen por ahora.',
  'boot.sourceFailedHint': 'Se perdió la conexión. Vuelve a intentarlo o sal de este origen.',
  'boot.retryQueued':
    'Se esperará hasta {seconds} s al intento anterior. Si ya terminó, el nuevo empieza inmediatamente.',
  'boot.reloadHint':
    'Si la interfaz no responde, recarga la página. Se reiniciará la interfaz de todas las instancias conectadas.',
  'action.connect': 'Conectar',
  'bootGap.title': 'La interfaz de este origen está limitada',
  'bootGap.body.graphUnavailable':
    'El origen no entregó a tiempo el grafo de complementos del cliente. No se cargaron sus complementos y faltarán vistas como la conversación.',
  'bootGap.body.localGraphNotInjected':
    'Falta el grafo de complementos del dsh local (404 o método ausente). La aplicación siempre lo inyecta. Revisa la instalación y los paquetes iniciales. No se cargaron complementos y faltarán vistas como la conversación.',
  'bootGap.body.requiredServicesMissing':
    'El origen no proporcionó un servicio necesario para la interfaz. No se registraron las vistas que dependen de él, como la conversación.',
  'bootGap.body.deferredRegistrationFailed':
    'No se registró una familia de complementos de interfaz. Faltan sus vistas y puntos de extensión.',
  'bootGap.services': 'Servicios que faltan',
  'bootGap.injectedBy': 'Complementos en espera de esos servicios',
  'bootGap.failedPlugins': 'Complementos sin registrar',
  'bootGap.action.autoRetry':
    'Se volverá a cargar una vez cuando el origen esté listo. Si el problema persiste, corrígelo en el origen.',
  'bootGap.action.manual':
    'Si persiste, actualiza o ajusta el entorno dsh del origen. Puede ser antiguo o faltarle complementos necesarios para esta página.',
  'bootGap.action.manualLocal':
    'En Ajustes → Conexiones, reinicia el dsh local y vuelve a cargar el origen. Si persiste, copia y envía el diagnóstico desde allí. La aplicación proporciona el grafo de complementos, por lo que es un problema de instalación.',
  'bootGap.detail': 'Diagnóstico',
  'boot.starting': 'Iniciando…',
  'error.ui.title': 'Error de interfaz',
  'error.unknown': 'Error desconocido',
  'open.failed.sourceGone': 'No se pudo abrir la sesión. El origen {source} ya no está registrado.',
  'open.failed.detail': 'No se pudo abrir la sesión: {detail}',
  'open.failed.sourceRebuilt': 'El origen {source} se eliminó y volvió a crear. No se abrió la notificación obsoleta.',
  'fatal.boot.title': 'No se pudo iniciar la instancia',
  'fatal.entries.title': 'No se pudieron cargar los complementos',
  'fatal.controlPlane.title': 'No se puede acceder al plano de control',
  'fatal.harvestTimeout': 'La instancia no respondió en {seconds} s. Reintenta o cambia de origen.',
  'source.local': 'Instancia local',
  'session.untitled': 'Sesión sin título',
  'composer.modelUnconfirmed': 'Cambio de modelo sin confirmar. Comprueba el modelo antes de enviar.',
  'composer.unconfirmed': 'Mensaje sin confirmar. Despliega para copiarlo.',
  'composer.discard': 'Descartar borrador',
  'sessionOpen.switching': 'Abriendo la conversación seleccionada…',
  'sessionOpen.waiting': 'La conversación sigue cargándose. Puedes esperar al host.',
  'sessionOpen.failed':
    'No se cargó la conversación. Si el host no responde, reintentar tampoco recupera el historial perdido.',
  'transcriptFind.label': 'Buscar en la conversación cargada',
  'transcriptFind.previous': 'Coincidencia anterior',
  'transcriptFind.next': 'Coincidencia siguiente',
  'transcriptFind.close': 'Cerrar búsqueda',
  'transcriptFind.none': 'Sin coincidencias en la conversación cargada',
  'transcriptCopy.partial':
    'La selección incluye texto no renderizado. No se modificó el portapapeles. Copia por partes o usa «Copiar Markdown» en el menú del título de la sesión.',
  'notification.sessionComplete': 'Sesión completada',
  'notification.goalCompleted': 'Objetivo completado',
  'notification.goalBlocked': 'Objetivo bloqueado',
  'notification.goalStopped': 'La ejecución del objetivo no continuó',
  'notification.awaitingAnswer': 'El agente espera tu respuesta',
  'notification.awaitingApproval': 'El agente solicita tu aprobación',
  'sessionStall.text':
    'No se puede confirmar el estado de las sesiones de {sources}. Es posible que la conexión esté bloqueada.',
  'sessionStall.separator': ', ',
  'sourceAuth.rejected': '{source} rechazó la autenticación de la conexión de sesión.',
  'sourceAuth.retry': 'Reintentar autenticación',
  'sessionStall.reconnect': 'Reconectar',
  'sessionStall.reload': 'Recargar la página de la aplicación',
  'sessionStall.dismiss': 'Descartar',
}
