export const de = {
  'action.retry': 'Erneut versuchen',
  'action.switchServer': 'Zu einem anderen Server wechseln:',
  'boot.loading': '{label} wird geladen…',
  'boot.loadingHint': 'Beim ersten Öffnen wird die gesamte Oberfläche geladen',
  'boot.deferred': '{label} ist nicht verbunden',
  'boot.deferredHint': 'Verbinden Sie diese Quelle und öffnen Sie die Sitzung erneut.',
  'boot.linkDown': 'Verbindung zu {label} nicht verfügbar',
  'boot.linkDownHint':
    'Die Verbindung zur Quelle ist unterbrochen. Neue Anfragen schlagen sofort fehl. Nach der Wiederherstellung erfolgt ein automatischer Neuversuch.',
  'boot.elapsed': 'Wartezeit: {seconds} s',
  'boot.stuckHint': 'Noch nicht bereit. Warten Sie weiter oder verlassen Sie diese Quelle vorerst.',
  'boot.sourceFailedHint': 'Verbindung abgebrochen. Versuchen Sie es erneut oder verlassen Sie die Quelle.',
  'boot.retryQueued':
    'Der neue Versuch wartet bis zu etwa {seconds} s auf den vorherigen. Ist dieser beendet, beginnt er sofort.',
  'boot.reloadHint':
    'Wenn die Oberfläche nicht reagiert, laden Sie die App-Seite neu. Dies startet die Oberfläche aller verbundenen Instanzen neu.',
  'action.connect': 'Verbinden',
  'bootGap.title': 'Die Oberfläche dieser Quelle ist eingeschränkt',
  'bootGap.body.graphUnavailable':
    'Die Quelle lieferte den Client-Plugin-Graphen beim Start nicht rechtzeitig. Keine ihrer Erweiterungen wurde geladen. Abhängige Bereiche wie der Gesprächsinhalt fehlen.',
  'bootGap.body.localGraphNotInjected':
    'Dem lokalen dsh fehlt der von der App bereitgestellte Plugin-Graph (404 oder fehlende Methode). Installation oder Startpakete sind unvollständig oder unwirksam. Ohne Plugins fehlen Ansichten wie der Gesprächsinhalt.',
  'bootGap.body.requiredServicesMissing':
    'Ein benötigter Frontend-Dienst fehlt. Abhängige Ansichten wie der Gesprächsinhalt werden nicht registriert.',
  'bootGap.body.deferredRegistrationFailed':
    'Eine Frontend-Plugin-Gruppe konnte nicht registriert werden. Ihre Ansichten und Slots fehlen.',
  'bootGap.services': 'Fehlende Dienste',
  'bootGap.injectedBy': 'Darauf wartende Plugins',
  'bootGap.failedPlugins': 'Nicht registrierte Plugins',
  'bootGap.action.autoRetry':
    'Sobald die Quelle bereit ist, wird sie einmal automatisch neu geladen. Bleibt das Problem bestehen, beheben Sie es an der Quelle.',
  'bootGap.action.manual':
    'Bei anhaltenden Problemen aktualisieren Sie die dsh-Laufzeitumgebung der Quelle oder gleichen Sie sie ab. Häufig ist sie veraltet oder benötigte Plugins fehlen.',
  'bootGap.action.manualLocal':
    'Starten Sie das lokale dsh unter Einstellungen → Verbindungen neu und laden Sie die Quelle erneut. Falls nötig, kopieren und melden Sie dort die Diagnose. Der Plugin-Graph stammt aus der App. Prüfen Sie die Installation.',
  'bootGap.detail': 'Diagnose',
  'boot.starting': 'Wird gestartet…',
  'error.ui.title': 'Oberflächenfehler',
  'error.unknown': 'Unbekannter Fehler',
  'open.failed.sourceGone': 'Sitzung konnte nicht geöffnet werden. Die Quelle {source} ist nicht mehr registriert.',
  'open.failed.detail': 'Sitzung konnte nicht geöffnet werden: {detail}',
  'open.failed.sourceRebuilt':
    'Quelle {source} wurde neu angelegt. Die veraltete Benachrichtigung wurde nicht geöffnet.',
  'fatal.boot.title': 'Instanz konnte nicht gestartet werden',
  'fatal.entries.title': 'Plugins konnten nicht geladen werden',
  'fatal.controlPlane.title': 'Steuerungsebene nicht erreichbar',
  'fatal.harvestTimeout': 'Beim Start nach {seconds} s keine Antwort. Erneut versuchen oder Quelle wechseln.',
  'source.local': 'Lokale Instanz',
  'session.untitled': 'Unbenannte Sitzung',
  'composer.modelUnconfirmed': 'Modellwechsel unbestätigt. Prüfen Sie vor dem Senden das Modell.',
  'composer.unconfirmed': 'Nachricht unbestätigt. Zum Kopieren aufklappen.',
  'composer.discard': 'Entwurf verwerfen',
  'sessionOpen.switching': 'Ausgewählte Unterhaltung wird geöffnet…',
  'sessionOpen.waiting': 'Die Unterhaltung wird geladen. Sie können weiter auf den Host warten.',
  'sessionOpen.failed':
    'Unterhaltung konnte nicht geladen werden. Ohne Antwort vom Host kann auch ein erneuter Versuch fehlende Einträge nicht wiederherstellen.',
  'transcriptFind.label': 'Geladene Unterhaltung durchsuchen',
  'transcriptFind.previous': 'Vorheriger Treffer',
  'transcriptFind.next': 'Nächster Treffer',
  'transcriptFind.close': 'Suche schließen',
  'transcriptFind.none': 'Keine Treffer in der geladenen Unterhaltung',
  'transcriptCopy.partial':
    'Die Auswahl reicht über den dargestellten Text hinaus. Die Zwischenablage bleibt unverändert. Kopieren Sie kleinere Abschnitte oder wählen Sie „Markdown kopieren“ im Sitzungsmenü.',
  'notification.sessionComplete': 'Sitzung abgeschlossen',
  'notification.goalCompleted': 'Ziel erreicht',
  'notification.goalBlocked': 'Ziel blockiert',
  'notification.goalStopped': 'Ziel wurde nicht weiter ausgeführt',
  'notification.awaitingAnswer': 'Der Agent wartet auf Ihre Antwort',
  'notification.awaitingApproval': 'Der Agent bittet um Ihre Genehmigung',
  'sessionStall.text': 'Der Sitzungsstatus von {sources} ist unklar. Die Verbindung reagiert möglicherweise nicht.',
  'sessionStall.separator': ', ',
  'sourceAuth.rejected': '{source} hat die Authentifizierung der Sitzungsverbindung abgelehnt.',
  'sourceAuth.retry': 'Authentifizierung wiederholen',
  'sessionStall.reconnect': 'Erneut verbinden',
  'sessionStall.reload': 'App-Seite neu laden',
  'sessionStall.dismiss': 'Ausblenden',
}
