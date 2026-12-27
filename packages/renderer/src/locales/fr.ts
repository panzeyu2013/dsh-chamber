export const fr = {
  'action.retry': 'Réessayer',
  'action.switchServer': 'Changer de serveur :',
  'boot.loading': 'Chargement de {label}…',
  'boot.loadingHint': 'L’interface complète se charge à la première ouverture',
  'boot.deferred': '{label} n’est pas connecté',
  'boot.deferredHint': 'Connectez cette source, puis rouvrez la session.',
  'boot.linkDown': 'Liaison de {label} indisponible',
  'boot.linkDownHint':
    'La liaison avec cette source est interrompue. Les nouvelles requêtes échouent immédiatement. Une nouvelle tentative aura lieu au retour du réseau.',
  'boot.elapsed': 'Attente de {seconds} s',
  'boot.stuckHint': 'La source n’est pas encore prête. Vous pouvez patienter ou la quitter pour le moment.',
  'boot.sourceFailedHint': 'Connexion perdue. Réessayez ou quittez cette source pour le moment.',
  'boot.retryQueued':
    'Attente de la tentative précédente pendant environ {seconds} s au maximum. Si elle est terminée, la nouvelle démarre immédiatement.',
  'boot.reloadHint':
    'Si l’interface ne répond plus, rechargez la page. L’interface de toutes les instances connectées redémarrera.',
  'action.connect': 'Se connecter',
  'bootGap.title': 'L’interface de cette source est limitée',
  'bootGap.body.graphUnavailable':
    'Cette source n’a pas fourni son graphe d’extensions à temps au démarrage. Aucune extension cliente n’a été chargée. Les vues associées, dont la conversation, sont absentes.',
  'bootGap.body.localGraphNotInjected':
    'Graphe d’extensions dsh local absent (404 ou méthode manquante). L’application l’injecte normalement. Vérifiez l’installation et les paquets initiaux. Aucune extension n’a été chargée et la conversation ne s’affichera pas.',
  'bootGap.body.requiredServicesMissing':
    'La source n’a pas fourni un service requis par la page. Les vues qui en dépendent, dont la conversation, ne sont pas enregistrées.',
  'bootGap.body.deferredRegistrationFailed':
    'Une famille d’extensions n’a pas pu être enregistrée. Ses vues et emplacements sont absents.',
  'bootGap.services': 'Services manquants',
  'bootGap.injectedBy': 'Extensions en attente de ces services',
  'bootGap.failedPlugins': 'Extensions non enregistrées',
  'bootGap.action.autoRetry':
    'Un rechargement automatique aura lieu lorsque la source sera prête. Si le problème persiste, corrigez-le à la source.',
  'bootGap.action.manual':
    'Si le problème persiste, mettez à jour ou alignez l’environnement dsh de la source. Sa version est peut-être ancienne ou certaines extensions sont absentes.',
  'bootGap.action.manualLocal':
    'Redémarrez dsh local dans Paramètres → Connexions, puis rechargez cette source. Si nécessaire, copiez et transmettez le diagnostic depuis cette page. L’application fournit le graphe d’extensions. Vérifiez l’intégrité de l’installation.',
  'bootGap.detail': 'Diagnostic',
  'boot.starting': 'Démarrage…',
  'error.ui.title': 'Erreur d’interface',
  'error.unknown': 'Erreur inconnue',
  'open.failed.sourceGone': 'Impossible d’ouvrir la session. La source {source} n’est plus enregistrée.',
  'open.failed.detail': 'Impossible d’ouvrir la session : {detail}',
  'open.failed.sourceRebuilt':
    'La source {source} a été supprimée puis recréée. L’ancienne notification n’a pas été ouverte.',
  'fatal.boot.title': 'Échec du démarrage de l’instance',
  'fatal.entries.title': 'Échec du chargement des extensions',
  'fatal.controlPlane.title': 'Plan de contrôle inaccessible',
  'fatal.harvestTimeout': 'Aucune réponse au démarrage après {seconds} s. Réessayez ou changez de source.',
  'source.local': 'Instance locale',
  'session.untitled': 'Session sans titre',
  'composer.modelUnconfirmed': 'Changement de modèle non confirmé. Vérifiez le modèle avant tout envoi.',
  'composer.unconfirmed': 'Message non confirmé. Développez pour copier le texte.',
  'composer.discard': 'Supprimer ce brouillon',
  'sessionOpen.switching': 'Ouverture de la conversation sélectionnée…',
  'sessionOpen.waiting': 'Chargement en cours. Vous pouvez attendre la réponse de l’hôte.',
  'sessionOpen.failed':
    'La conversation n’a pas été chargée. Sans réponse de l’hôte, une nouvelle tentative ne récupérera pas l’historique manquant.',
  'transcriptFind.label': 'Rechercher dans la conversation chargée',
  'transcriptFind.previous': 'Résultat précédent',
  'transcriptFind.next': 'Résultat suivant',
  'transcriptFind.close': 'Fermer la recherche',
  'transcriptFind.none': 'Aucun résultat dans la conversation chargée',
  'transcriptCopy.partial':
    'La sélection dépasse le texte affiché. Le presse-papiers reste inchangé. Copiez par sections ou utilisez « Copier le Markdown » dans le menu du titre de la session.',
  'notification.sessionComplete': 'Session terminée',
  'notification.goalCompleted': 'Objectif atteint',
  'notification.goalBlocked': 'Objectif bloqué',
  'notification.goalStopped': 'L’exécution de l’objectif a été interrompue',
  'notification.awaitingAnswer': 'L’agent attend votre réponse',
  'notification.awaitingApproval': 'L’agent demande votre approbation',
  'sessionStall.text': 'Impossible de confirmer l’état des sessions de {sources}. La connexion est peut-être bloquée.',
  'sessionStall.separator': ', ',
  'sourceAuth.rejected': '{source} a refusé l’authentification de la connexion de session.',
  'sourceAuth.retry': 'Réessayer l’authentification',
  'sessionStall.reconnect': 'Se reconnecter',
  'sessionStall.reload': 'Recharger la page de l’application',
  'sessionStall.dismiss': 'Fermer',
}
