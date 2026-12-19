export const pt = {
  'action.retry': 'Tentar novamente',
  'action.switchServer': 'Mudar para outro servidor:',
  'boot.loading': 'Carregando {label}…',
  'boot.loadingHint': 'A interface completa é carregada na primeira abertura',
  'boot.deferred': '{label} não está conectado',
  'boot.deferredHint': 'Conecte esta origem e abra a sessão novamente.',
  'boot.linkDown': 'Conexão de {label} indisponível',
  'boot.linkDownHint':
    'A conexão com esta origem caiu. Novas solicitações falham de imediato. Uma nova tentativa será feita quando a rede voltar.',
  'boot.elapsed': 'Aguardando {seconds} s',
  'boot.stuckHint': 'A origem ainda não está pronta. Aguarde ou saia dela por enquanto.',
  'boot.sourceFailedHint': 'A conexão caiu. Tente novamente ou saia desta origem por enquanto.',
  'boot.retryQueued':
    'A nova tentativa aguarda até cerca de {seconds} s pela anterior. Se já terminou, começa de imediato.',
  'boot.reloadHint':
    'Se a interface não responder, recarregue a página. Isso reinicia a interface de todas as instâncias conectadas.',
  'action.connect': 'Conectar',
  'bootGap.title': 'A interface desta origem está limitada',
  'bootGap.body.graphUnavailable':
    'A origem não enviou o grafo de plugins do cliente a tempo na inicialização. Nenhum plugin foi carregado e áreas como a conversa não serão exibidas.',
  'bootGap.body.localGraphNotInjected':
    'Falta o grafo de plugins do dsh local (404 ou método ausente). O aplicativo sempre o injeta. Verifique a instalação e os pacotes iniciais. Os plugins não foram carregados e áreas como a conversa não serão exibidas.',
  'bootGap.body.requiredServicesMissing':
    'A origem não forneceu um serviço necessário à página. As áreas que dependem dele, como a conversa, não foram registradas.',
  'bootGap.body.deferredRegistrationFailed':
    'Um grupo de plugins de interface não foi registrado. Suas áreas e slots estão ausentes.',
  'bootGap.services': 'Serviços ausentes',
  'bootGap.injectedBy': 'Plugins aguardando esses serviços',
  'bootGap.failedPlugins': 'Plugins não registrados',
  'bootGap.action.autoRetry':
    'Quando a origem estiver pronta, ela será recarregada uma vez. Se o problema persistir, corrija-o na origem.',
  'bootGap.action.manual':
    'Se persistir, atualize ou alinhe o ambiente dsh na origem. A versão pode estar desatualizada ou faltam plugins necessários à página.',
  'bootGap.action.manualLocal':
    'Reinicie o dsh local em Configurações → Conexões e recarregue a origem. Se persistir, copie o diagnóstico nessa tela e envie um relato. O grafo de plugins vem do aplicativo, indicando falha na instalação.',
  'bootGap.detail': 'Diagnóstico',
  'boot.starting': 'Iniciando…',
  'error.ui.title': 'Erro de interface',
  'error.unknown': 'Erro desconhecido',
  'open.failed.sourceGone': 'Não foi possível abrir a sessão. A origem {source} não está mais registrada.',
  'open.failed.detail': 'Não foi possível abrir a sessão: {detail}',
  'open.failed.sourceRebuilt': 'A origem {source} foi recriada. A notificação antiga não foi aberta.',
  'fatal.boot.title': 'Falha ao iniciar a instância',
  'fatal.entries.title': 'Falha ao carregar os plugins',
  'fatal.controlPlane.title': 'Não foi possível acessar o plano de controle',
  'fatal.harvestTimeout': 'A instância não respondeu em {seconds} s. Tente novamente ou mude de origem.',
  'source.local': 'Instância local',
  'session.untitled': 'Sessão sem título',
  'sessionOpen.switching': 'Abrindo a conversa selecionada…',
  'sessionOpen.waiting': 'A conversa ainda está carregando. Você pode aguardar o host.',
  'sessionOpen.failed':
    'A conversa não foi carregada. Se o host não responder, tentar novamente não recuperará o histórico ausente.',
  'transcriptFind.label': 'Buscar na conversa carregada',
  'transcriptFind.previous': 'Resultado anterior',
  'transcriptFind.next': 'Próximo resultado',
  'transcriptFind.close': 'Fechar pesquisa',
  'transcriptFind.none': 'Nenhum resultado na conversa carregada',
  'transcriptCopy.partial':
    'A seleção inclui texto fora da área exibida. A área de transferência não mudou. Copie em partes ou use “Copiar Markdown” no menu do título da sessão.',
  'notification.sessionComplete': 'Sessão concluída',
  'notification.goalCompleted': 'Objetivo concluído',
  'notification.goalBlocked': 'Objetivo bloqueado',
  'notification.goalStopped': 'A execução do objetivo não continuou',
  'notification.awaitingAnswer': 'O agente aguarda sua resposta',
  'notification.awaitingApproval': 'O agente solicita sua aprovação',
  'sessionStall.text': 'Não foi possível confirmar o estado das sessões de {sources}. A conexão pode estar travada.',
  'sessionStall.separator': ', ',
  'sourceAuth.rejected': '{source} rejeitou a autenticação da conexão da sessão.',
  'sourceAuth.retry': 'Tentar autenticar novamente',
  'sessionStall.reconnect': 'Reconectar',
  'sessionStall.reload': 'Recarregar página do aplicativo',
  'sessionStall.dismiss': 'Dispensar',
}
