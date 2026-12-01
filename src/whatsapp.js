const fs = require('fs');
const path = require('path');
const { LRUCache } = require('lru-cache');
const {
  default: makeWASocket,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  downloadMediaMessage,
  isJidBroadcast,
  isJidNewsletter,
  normalizeMessageContent,
  proto,
} = require('@whiskeysockets/baileys');
const QRCode = require('qrcode');
const pino = require('pino');
const { EventEmitter } = require('events');
const { useAtomicAuthState, flushAuthWrites } = require('./authState');
const { saveMedia } = require('./media');
const { convertToOggOpus } = require('./audioConvert');

// Teto de tentativas de reconexão CONSECUTIVAS pra um código "temporário"
// (não um dos PERMANENT_CODES abaixo) — ver comentário no handler de
// 'connection.update' (2026-09-30). Com o backoff exponencial até 5min de
// teto, 20 tentativas já passam de 1h30 insistindo — tempo generoso pra
// qualquer instabilidade de rede real se resolver sozinha, mas finito o
// bastante pra não deixar uma sessão morta (número trocado de aparelho,
// instância de teste abandonada) reconectando pra sempre.
const MAX_CONSECUTIVE_FAILURES = Number(process.env.MAX_RECONNECT_ATTEMPTS || 20);
// Itens do cache de vínculos LID↔telefone por sessão (pn: e lid: contam separado). Fora dele vai ao disco.
const LID_CACHE_MAX = Number(process.env.LID_CACHE_MAX || 4000);

// Versão do WhatsApp Web usada no socket, em cache (2026-11-03). Antes, TODO
// start() — inclusive cada tentativa de reconexão de sessão caída — fazia uma
// chamada de rede ao GitHub (fetchLatestBaileysVersion). Medido em produção:
// ~4.800 inícios de socket em ~1h40, ou seja, milhares de chamadas à toa.
//
// 2026-11-10: só guarda em cache a versão que veio DE FATO do GitHub. Quando a
// consulta falha, fetchLatestBaileysVersion não lança erro: devolve a versão velha
// embutida no pacote (isLatest:false), e o cache antigo a guardava por 6 h. O
// WhatsApp recusa versão velha com 405: o worker que subiu na hora em que o DNS
// falhou (09:05 UTC) ficou 6 h sem conseguir logar nenhuma das ~265 sessões, e 142
// delas esgotaram as tentativas. Agora a falha não é cacheada (nova consulta em
// 30 s), usa a última versão boa (memória, ou arquivo, que sobrevive a reinício de
// worker) e um 405 invalida o cache.
const VERSION_TTL_MS = 6 * 60 * 60 * 1000;
const VERSION_RETRY_MS = 30 * 1000;
const VERSION_FILE = path.join(process.env.AUTH_FOLDER || './auth_session', '.wa-version.json');
let versionCache = null; // { version, at } — só de consulta que deu certo
let versionFailedAt = 0;
let versionFallback = null; // versão embutida no pacote, último recurso
function readSavedVersion() {
  try {
    const v = JSON.parse(fs.readFileSync(VERSION_FILE, 'utf8')).version;
    return Array.isArray(v) && v.length === 3 ? v : null;
  } catch {
    return null;
  }
}
function invalidateBaileysVersion() {
  if (versionCache && Date.now() - versionCache.at < 60 * 1000) return; // acabou de consultar: não adianta de novo
  versionCache = null;
  versionFailedAt = 0;
}
async function getBaileysVersion() {
  if (versionCache && Date.now() - versionCache.at < VERSION_TTL_MS) return versionCache.version;
  if (Date.now() - versionFailedAt >= VERSION_RETRY_MS) {
    // 2026-12-01: a fonte primária é o próprio WhatsApp Web (sw.js). O arquivo do GitHub do
    // Baileys atrasa em relação à versão aceita e o WhatsApp passou a recusar com 405.
    let r = await fetchLatestWaWebVersion({}).catch((error) => ({ isLatest: false, error }));
    if (!(r.isLatest && Array.isArray(r.version))) {
      r = await fetchLatestBaileysVersion().catch((error) => ({ isLatest: false, error }));
    }
    if (r.isLatest && Array.isArray(r.version)) {
      versionCache = { version: r.version, at: Date.now() };
      try { fs.writeFileSync(VERSION_FILE, JSON.stringify({ version: r.version, at: Date.now() })); } catch { /* só perde a cópia em disco */ }
      return r.version;
    }
    versionFailedAt = Date.now();
    if (r.version) versionFallback = r.version;
    console.warn(`[whatsapp] não consegui a versão atual do WhatsApp Web (${r.error?.message || 'sem detalhe'}) — usando a última boa`);
  }
  return versionCache?.version || readSavedVersion() || versionFallback;
}

// 2026-11-10: depois que a sessão JÁ sincronizou histórico uma vez, o histórico RECENT
// que o WhatsApp manda de novo a cada reconexão não é baixado nem processado. Medido em
// produção: 449 mil das 461 mil mensagens de histórico em 40 h eram RECENT repetido (lotes
// de 5 mil por sessão). Com centenas de sessões religando juntas, o Baileys decodifica tudo
// isso em memória ANTES do nosso handler: o heap do worker ia de 350 MB a 4,7 GB em 20 min,
// travava o event loop (408 em todas as sessões) e morria por falta de memória. Mensagem
// recebida com a sessão fora do ar continua chegando pela entrega normal ao reconectar; o
// botão "Sincronizar conversa" (ON_DEMAND) segue funcionando. HISTORY_SKIP_RECENT=off volta
// ao comportamento antigo.
const HISTORY_SKIP_RECENT = process.env.HISTORY_SKIP_RECENT !== 'off';

// Sincronização de histórico (messaging-history.set) processada UMA POR VEZ no
// processo inteiro. Medido em produção (2026-11-03): 14 sessões recém-pareadas
// recebendo, juntas, ~100 lotes de 5.000 mensagens em ~1h40 faziam o atraso do
// event loop passar de 1s (p99), o RSS do node chegar a 6,7 GB e o processo
// morrer (OOM do kernel e FatalProcessOutOfMemory do V8) — derrubando todas as
// conexões. Em fila, o custo vira tempo de espera de quem acabou de parear, não
// queda pra todo mundo.
let historyChain = Promise.resolve();
function runHistoryExclusive(fn) {
  const run = historyChain.then(fn, fn);
  historyChain = run.catch(() => {});
  return run;
}
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

// libsignal despeja com console.info/warn o objeto INTEIRO da sessão de
// criptografia ("Closing session: SessionEntry {...}"), incluindo chaves
// privadas, a cada troca de chave — 40+ vezes por hora nos logs de produção
// (2026-11-03). Além de vazar segredo pro log do Docker, custa CPU e disco.
// Só essas mensagens são descartadas; qualquer outro console.* segue igual.
const LIBSIGNAL_NOISE = /^(Closing session|Opening session|Closing open session|Removing old closed session|Migrating session|Session already (closed|open)|Decrypted message with closed session)/;
for (const level of ['info', 'warn']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    if (typeof args[0] === 'string' && LIBSIGNAL_NOISE.test(args[0])) return;
    original(...args);
  };
}

// Mensagens que ESTA sessão enviou há pouco, por id (2026-11-03). O Baileys
// chama getMessage quando o aparelho do destinatário não consegue abrir a
// mensagem e pede reenvio (acontece com aparelho novo, troca de chave, LID).
// Sem getMessage o reenvio falha em silêncio: pro atendente a mensagem
// "foi enviada", mas no WhatsApp do cliente fica "aguardando a mensagem" ou
// nunca aparece. Guardamos só as últimas SENT_CACHE_MAX por sessão.
const SENT_CACHE_MAX = 300;

// Limite de arquivo recebido que o DapZap baixa e guarda (o bucket "media" do
// Supabase aceita até 25 MB, ver db/create-bucket.js).
const MEDIA_MAX_BYTES = Number(process.env.MEDIA_MAX_MB || 25) * 1024 * 1024;

// Marca de "Encaminhada" que o WhatsApp mostra em cima da mensagem.
const FORWARDED_CONTEXT = { isForwarded: true, forwardingScore: 1 };

/**
 * Encapsula UMA sessão de WhatsApp pessoal (um número).
 * Emite eventos que o resto da aplicação escuta:
 *   'qr'      -> novo QR Code disponível (data URL base64) para exibir na tela de login
 *   'status'  -> 'queued' | 'connecting' | 'online' | 'offline'
 *     ('queued' é setado de fora, por SessionManager._enqueuePairing — ver
 *     sessions.js — quando start() ainda não foi chamado, esperando vaga na
 *     fila de pareamento. Nunca emitido via this.emit('status', ...) daqui
 *     de dentro, só lido via getStatus(); o polling do frontend trata
 *     'queued' como "aguarde, sua vez está chegando", não como erro.)
 *   'message' -> nova mensagem (recebida), já normalizada
 *
 * AVISO: isto usa o protocolo não-oficial do WhatsApp Web (engenharia reversa via Baileys).
 * Não é a API oficial da Meta. Veja o aviso de risco de banimento já dado na conversa.
 */
class WhatsAppGateway extends EventEmitter {
  constructor({ authFolder, sessionId, isCardGroup, scheduleStart }) {
    super();
    this.authFolder = authFolder;
    // Reconexão automática entra na MESMA fila de logins do boot (SessionManager._enqueuePairing:
    // trava global de 5 s entre logins e no máximo 4 simultâneos). Antes o backoff chamava start()
    // direto: com 300 sessões caindo juntas (408) eram 30 logins em 40 s no mesmo IP, o padrão que
    // o WhatsApp pune (bans de 31/07 e 03/08). Sem isto (null), reconecta direto como antes.
    this.scheduleStart = scheduleStart || null;
    // Usado só pra prefixar arquivos de mídia salvos (ver saveMedia) — evita
    // colisão de nome quando duas instâncias diferentes geram o mesmo
    // key.id do WhatsApp (o espaço de ids não é coordenado entre contas).
    this.sessionId = sessionId;
    // Consulta se um JID de grupo é "grupo de card" (feature de Negócio, ver
    // wa_groups.source='card') — usado só pelo bypass condicional do
    // descarte de mensagem de grupo, abaixo. Injetado de fora (mesmo
    // espírito de authFolder/sessionId: esta classe não tem NENHUMA
    // dependência de banco, e não deveria passar a ter uma só pra isto —
    // quem instancia decide, via src/sessions.js/src/server.js). Default
    // seguro: nenhum grupo é "de card" até alguém passar a função real —
    // preserva o comportamento de descarte total pra qualquer código que
    // instancie este gateway sem passar essa opção.
    // Com cache curto (2026-11-03): um lote de histórico tem milhares de
    // mensagens de grupo e cada uma fazia uma consulta ao banco (pool de só 10
    // conexões), competindo com o login e o resto do app. "É de card" vale 10
    // min; "não é" vale 30s (um grupo de card acabou de ser criado pelo app).
    const rawIsCardGroup = isCardGroup || (async () => false);
    const cardCache = new Map(); // jid -> { v, until }
    this.isCardGroup = async (jid) => {
      const hit = cardCache.get(jid);
      if (hit && hit.until > Date.now()) return hit.v;
      const v = !!(await rawIsCardGroup(jid));
      if (cardCache.size >= 5000) cardCache.delete(cardCache.keys().next().value);
      cardCache.set(jid, { v, until: Date.now() + (v ? 10 * 60 * 1000 : 30 * 1000) });
      return v;
    };
    this.sock = null;
    this.status = 'offline';
    this.lastQrDataUrl = null;
    // true quando o WhatsApp encerrou a sessão pelo celular (loggedOut) — nesse
    // estado a sessão fica "morta" pra sempre até alguém chamar requestFreshQr().
    this.loggedOut = false;
    // true quando o WhatsApp recusou a conexão de forma que PARECE permanente
    // (403 forbidden, 440 connectionReplaced — outro dispositivo assumiu) mas
    // sem certeza absoluta de ser definitivo como loggedOut, então NÃO apaga
    // as credenciais sozinho (diferente de loggedOut) — só para de tentar
    // reconectar automaticamente e fica visível pro usuário decidir (ver
    // GET /instances, campo needsAttention). HANDOFF Parte CQ: até aqui,
    // qualquer código que não fosse loggedOut tentava de novo a cada 3s pra
    // sempre — 2 sessões banidas ficaram presas em loop (150 tentativas em 7
    // minutos), sobrecarregando o processo até o Swarm matá-lo (ExitCode
    // 137), o que derrubava TODAS as instâncias do servidor junto, mesmo as
    // saudáveis. Repetir reconexão numa conta já restrita também prolonga o
    // próprio bloqueio do lado do WhatsApp (cada tentativa reseta o timer de
    // cooldown) — parar de insistir sozinho é proteção pro usuário, não só
    // pro servidor.
    this.needsAttention = false;
    this.lastDisconnectReason = null;
    // Contagem de falhas consecutivas (zera ao conectar com sucesso) — usado
    // pro backoff crescente abaixo, segunda camada de proteção contra loop:
    // mesmo um código "temporário" que eu não tenha previsto como permanente
    // (ex: 408/503 batendo repetido) não fica preso em retry fixo de 3s pra
    // sempre, o intervalo cresce até um teto.
    this.consecutiveFailures = 0;
    // Contatos "vistos" via eventos do Baileys (contacts.upsert/update) —
    // Baileys não expõe uma chamada de "contar contatos" nem um snapshot
    // completo da agenda (só incrementos), então isto é um acumulado em
    // memória desde que o processo subiu, não a agenda telefônica real do
    // celular (que pode ter muito mais contatos nunca vistos pelo WhatsApp
    // Web). Zera a cada reinício do processo/reconexão do zero.
    this.contactIds = new Set();
    // Cache dos grupos de WhatsApp desta conta (jid -> { subject, size }), vindo
    // de UMA consulta groupFetchAllParticipating — ver _getGroups(). Serve pra
    // dar nome à conversa de grupo e pra contar grupos sem repetir a consulta
    // ao vivo a cada GET /instances.
    this.groupsCache = null; // { map: Map, at: number }
    this.groupsLoading = null;
    this.groupsRetryAt = 0;
    this.groupMetaTried = new Map();
    // Quantas mensagens de HISTÓRICO de cada grupo já foram salvas nesta
    // conexão (teto GROUP_HISTORY_MAX_PER_GROUP, ver messaging-history.set).
    this.groupHistoryCount = new Map();
    this.groupHistoryTotal = 0;
    // Controle de ciclo de vida do socket (2026-11-03). Antes start() não
    // tinha nenhuma trava: nada impedia dois sockets da MESMA sessão ao mesmo
    // tempo (cada um com sua cópia das chaves em memória, gravando na mesma
    // pasta — corrompe o estado de criptografia, e o WhatsApp responde com
    // "Over 2000 messages into the future"/"No session found"), nem um
    // reconexão agendada ressuscitar uma sessão já removida.
    this.starting = false;
    this.destroyed = false; // true após disconnect(): nunca mais inicia nem reconecta
    this.reconnectTimer = null;
    this.idleUnpaired = false; // sessão nunca pareada que parou de tentar (QR expirou)
    this.sentCache = new Map(); // id da mensagem -> proto da mensagem enviada
  }

  _rememberSent(result) {
    const id = result?.key?.id;
    if (!id || !result.message) return;
    this.sentCache.set(id, result.message);
    while (this.sentCache.size > SENT_CACHE_MAX) {
      this.sentCache.delete(this.sentCache.keys().next().value);
    }
  }

  // Encerra o socket atual (se houver) sem disparar o handler de 'close' dele.
  _teardownSocket() {
    const old = this.sock;
    if (!old) return;
    this.sock = null;
    try { old.ev.removeAllListeners(); } catch { /* já limpo */ }
    try { old.end(undefined); } catch { /* já fechado */ }
  }

  /**
   * Desligamento do processo (SIGTERM, ver SessionManager.shutdown): fecha o socket
   * sem deslogar (a sessão continua válida no WhatsApp e volta no próximo boot) e
   * impede qualquer reconexão agendada. Sem eventos de status: não é queda.
   */
  shutdown() {
    this.destroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._teardownSocket();
  }

  getContactCount() {
    return this.contactIds.size;
  }

  /**
   * Grupos reais que este número participa (não é a tabela `wa_groups` local,
   * que só guarda grupos CRIADOS por este app) — ver GET /instances em
   * src/routes/whatsapp.js, card de instância. Só funciona com a sessão
   * online; é uma chamada de rede ao WhatsApp (não instantânea).
   */
  async getGroupCount() {
    if (this.status !== 'online' || !this.sock) return null;
    try {
      const map = await this._getGroups(10 * 60 * 1000);
      return map ? map.size : null;
    } catch {
      return null;
    }
  }

  /**
   * Grupos desta conta (jid -> { subject, size }). UMA consulta ao WhatsApp
   * (groupFetchAllParticipating), reaproveitada por `maxAgeMs` — antes cada
   * GET /instances refazia essa consulta ao vivo por instância só pra contar
   * grupos, e o nome da conversa de grupo também precisa dela. Chamadas
   * simultâneas dividem a mesma consulta. Devolve o cache antigo se a sessão
   * não está online ou a consulta falhar (null se nunca houve cache).
   */
  async _getGroups(maxAgeMs = 6 * 60 * 60 * 1000) {
    if (this.groupsCache && Date.now() - this.groupsCache.at < maxAgeMs) return this.groupsCache.map;
    if (this.status !== 'online' || !this.sock) return this.groupsCache?.map || null;
    // Pausa depois de falha (2026-11-03): o WhatsApp respondia rate-overlimit e o
    // código tentava de novo a CADA mensagem de grupo (117 vezes em 20 min).
    if (this.groupsRetryAt && Date.now() < this.groupsRetryAt) return this.groupsCache?.map || null;
    if (!this.groupsLoading) {
      this.groupsLoading = (async () => {
        try {
          const groups = await this.sock.groupFetchAllParticipating();
          const map = new Map();
          for (const [jid, g] of Object.entries(groups || {})) {
            map.set(jid, { subject: g.subject || null, size: g.size ?? g.participants?.length ?? 0 });
          }
          this.groupsCache = { map, at: Date.now() };
          this.groupsRetryAt = 0;
          return map;
        } catch (err) {
          this.groupsRetryAt = Date.now() + (/rate/i.test(err.message) ? 30 : 5) * 60 * 1000;
          console.warn(`[whatsapp:${this.sessionId}] falha ao listar grupos (nova tentativa só depois da pausa):`, err.message);
          return this.groupsCache?.map || null;
        } finally {
          this.groupsLoading = null;
        }
      })();
    }
    return this.groupsLoading;
  }

  // Nome (assunto) do grupo, pra dar nome à conversa. null se não achar — a
  // conversa aparece com o JID até uma próxima mensagem trazer o nome.
  async _groupSubject(jid) {
    const known = (await this._getGroups())?.get(jid)?.subject;
    if (known) return known;
    // Grupo que entrou depois do cache: consulta pontual, no máximo 1 vez a
    // cada 10 min por grupo desconhecido (não martela o WhatsApp).
    const last = this.groupMetaTried.get(jid) || 0;
    if (Date.now() - last < 10 * 60 * 1000 || this.status !== 'online' || !this.sock) return null;
    if (this.groupsRetryAt && Date.now() < this.groupsRetryAt) return null; // WhatsApp limitando consultas de grupo
    this.groupMetaTried.set(jid, Date.now());
    try {
      const meta = await this.sock.groupMetadata(jid);
      if (meta?.subject && this.groupsCache) {
        this.groupsCache.map.set(jid, { subject: meta.subject, size: meta.size ?? meta.participants?.length ?? 0 });
      }
      return meta?.subject || null;
    } catch {
      return null;
    }
  }

  getStatus() {
    return this.status;
  }

  getLastQr() {
    return this.lastQrDataUrl;
  }

  async start() {
    if (this.destroyed || this.starting) return;
    this.starting = true;
    try {
      await this._start();
    } finally {
      this.starting = false;
    }
  }

  async _start() {
    this.idleUnpaired = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._teardownSocket();

    let authState;
    try {
      authState = await useAtomicAuthState(this.authFolder);
    } catch (err) {
      if (err.code !== 'AUTH_CREDS_CORRUPT') throw err;
      // creds.json ilegível e sem cópia boa: a sessão não tem como voltar. NÃO cria
      // credencial nova por cima das chaves antigas da pasta (era o que misturava
      // as chaves); marca como deslogada, e o próximo pedido de QR (requestFreshQr)
      // limpa a pasta e começa do zero.
      console.error(`[whatsapp:${path.basename(this.authFolder)}] ${err.message} — precisa parear de novo`);
      this.loggedOut = true;
      this.lastDisconnectReason = 'loggedOut';
      this.status = 'offline';
      this.emit('status', this.status);
      return;
    }
    const { state, saveCreds } = authState;
    const version = await getBaileysVersion();
    if (this.destroyed) return; // removida enquanto carregava
    // Lido UMA vez, antes de o socket abrir: durante a conexão o Baileys vai acrescentando
    // processedHistoryMessages e os pedaços seguintes do MESMO sync não podem ser descartados.
    const skipRecentHistory = HISTORY_SKIP_RECENT && (state.creds.processedHistoryMessages?.length || 0) > 0;

    const sock = makeWASocket({
      ...(version ? { version } : {}),
      // Chaves de criptografia com cache em memória (recomendado pelo Baileys):
      // sem isto TODA leitura/escrita de chave ia ao disco — a pasta de sessões
      // chegou a 3,5 milhões de arquivos, e o kernel passava metade do tempo
      // da CPU (50% sy) só em I/O de arquivo.
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' })),
      },
      getMessage: async (key) => this.sentCache.get(key.id),
      // child com a sessão: os erros do Baileys (descriptografia, stream) passam a dizer de qual sessão vêm
      logger: pino({ level: 'warn' }).child({ session: path.basename(this.authFolder) }),
      // QR só é necessário até o primeiro pareamento; depois disso a sessão fica
      // salva em `authFolder` e o login persiste entre reinícios do processo.
      printQRInTerminal: false,
      // 2026-11-03: syncFullHistory agora é FALSE por padrão. O default do
      // Baileys (true) manda `requireFullSync` no pareamento e o celular
      // despeja o histórico inteiro (cota de 10 GB) — o shouldSyncHistoryMessage
      // abaixo só descarta o tipo FULL DEPOIS que o app já baixou e decodificou
      // tudo, que é a parte pesada. Com false o celular manda só o histórico
      // recente. Só afeta pareamentos NOVOS (vai no payload de registro).
      // SYNC_FULL_HISTORY=true volta ao comportamento antigo.
      syncFullHistory: process.env.SYNC_FULL_HISTORY === 'true',
      // Antes: syncFullHistory já era o default (true) — só PEDIA o histórico
      // completo ao celular. Quem de fato decide o que chega no evento
      // messaging-history.set é shouldSyncHistoryMessage.
      //
      // REVERTIDO (2026-10-02) — mitigação de risco de ban no 1º pareamento.
      // Caso real reportado: Natasha Teixeira conectou um número com 2169
      // contatos/histórico grande e levou `forbidden` do WhatsApp em menos
      // de 20min (ver instance_connection_events, instanceId ..._45066).
      // syncType FULL é exatamente o sync PROFUNDO (todo o histórico
      // guardado no celular, não só recente) — pra uma conta com muito
      // histórico, isso gera um pico grande de tráfego logo nos primeiros
      // minutos de conexão, um padrão que sistemas de detecção de
      // automação do WhatsApp monitoram. Não dá pra eliminar o risco de
      // ban (Baileys é uma API não-oficial, o WhatsApp pode banir por
      // qualquer motivo a qualquer momento — isso não é um bug deste app),
      // mas bloquear o sync mais pesado reduz um fator real sob nosso
      // controle. RECENT/INITIAL_BOOTSTRAP continuam liberados (trazem
      // conversas em andamento recentes, é o que a maioria dos usuários
      // precisa no dia a dia) — só o FULL (histórico muito antigo) deixa
      // de chegar automaticamente no pareamento. Dedupe por
      // (conversation_id, wa_message_id) em store.addMessage continua
      // cobrindo qualquer mensagem que chegue mais de uma vez.
      shouldSyncHistoryMessage: (msg) => {
        if (msg.syncType === proto.HistorySync.HistorySyncType.FULL) return false;
        if (skipRecentHistory && msg.syncType === proto.HistorySync.HistorySyncType.RECENT) return false;
        return true;
      },
    });
    this.sock = sock;

    // Vínculos LID↔telefone em lote (2026-11-26). O Baileys grava cada vínculo que chega na
    // sincronização de contatos com uma gravação própria (lid-mapping.update -> storeLIDPNMappings),
    // todas esperando a mesma trava: numa conta grande são milhares de promessas pendentes e o heap
    // do worker ia de 1,7 GB a 3,1 GB em menos de 1 min (4 workers mortos em 26/11, ver
    // /tmp/node-reports/heap-w*.txt). Aqui junta tudo por 1 s e grava em lotes de 200, um de cada vez.
    // O cache de vínculos do Baileys também criava um timer por item (ttlAutopurge, 3 dias): vira um
    // LRU de tamanho fixo, sem timers.
    const lidMapping = sock.signalRepository?.lidMapping;
    if (lidMapping) {
      lidMapping.mappingCache = new LRUCache({ max: LID_CACHE_MAX });
      sock.ev.removeAllListeners('lid-mapping.update');
      const pendingLid = new Map(); // pn -> lid (repetido no mesmo segundo grava uma vez só)
      let lidTimer = null;
      let lidWriting = false;
      const flushLid = async () => {
        lidTimer = null;
        if (lidWriting || this.sock !== sock) return;
        lidWriting = true;
        try {
          while (pendingLid.size && this.sock === sock) {
            const batch = [];
            for (const [pn, lid] of pendingLid) {
              batch.push({ lid, pn });
              pendingLid.delete(pn);
              if (batch.length >= 200) break;
            }
            await lidMapping.storeLIDPNMappings(batch).catch((err) =>
              console.warn(`[whatsapp:${path.basename(this.authFolder)}] falha ao gravar ${batch.length} vínculos LID:`, err.message)
            );
          }
        } finally {
          lidWriting = false;
          if (this.sock !== sock) pendingLid.clear();
          else if (pendingLid.size && !lidTimer) lidTimer = setTimeout(flushLid, 1000);
        }
      };
      sock.ev.on('lid-mapping.update', ({ lid, pn } = {}) => {
        if (!lid || !pn) return;
        pendingLid.set(pn, lid);
        if (!lidTimer && !lidWriting) lidTimer = setTimeout(flushLid, 1000);
      });
    }

    // Guarda o proto de tudo que esta sessão envia (texto, mídia, reação...)
    // pra responder ao getMessage acima.
    const originalSend = sock.sendMessage.bind(sock);
    sock.sendMessage = async (...args) => {
      const result = await originalSend(...args);
      this._rememberSent(result);
      return result;
    };

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      // Evento de um socket já substituído/encerrado: ignora (senão agendaria
      // uma reconexão duplicada e abriria um 2º socket da mesma sessão).
      if (sock !== this.sock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.lastQrDataUrl = await QRCode.toDataURL(qr);
        this.status = 'connecting';
        this.loggedOut = false; // já estamos num pareamento novo, não é mais uma sessão "morta"
        this.emit('qr', this.lastQrDataUrl);
        this.emit('status', this.status);
      }

      if (connection === 'open') {
        this.status = 'online';
        this.lastQrDataUrl = null;
        this.loggedOut = false;
        this.needsAttention = false; // reconectou de verdade -> não é mais um caso "parado"
        this.consecutiveFailures = 0; // zera o backoff, a próxima queda começa do intervalo mínimo de novo
        this.emit('status', this.status);
        console.log('[whatsapp] conectado com sucesso');
      }

      if (connection === 'close') {
        this.status = 'offline';
        this.emit('status', this.status);

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        // Códigos que o WhatsApp usa pra recusar de forma que NÃO é queda de
        // rede — insistir reconectando não resolve, só desperdiça e (pior)
        // prolonga o próprio bloqueio do lado do WhatsApp (ver comentário no
        // construtor). forbidden (403): conta restrita/banida ou credencial
        // rejeitada. connectionReplaced (440): outro dispositivo assumiu essa
        // sessão — reconectar aqui brigaria com o outro dispositivo pra
        // sempre. badSession (500): credenciais corrompidas, só resolve com
        // pareamento novo.
        const PERMANENT_CODES = new Set([
          DisconnectReason.forbidden,
          DisconnectReason.connectionReplaced,
          // badSession (500) SAIU daqui em 2026-11-04: em produção ele vem de um
          // stream:error passageiro (ex: ack de mídia de status) — 57 sessões caíram
          // assim em 2 h e ficavam paradas até alguém clicar "Tentar reconectar",
          // recebendo nada no DapZap com o WhatsApp funcionando no celular. Agora
          // reconecta com backoff; o teto de tentativas (MAX_RECONNECT_ATTEMPTS)
          // continua protegendo contra loop se for credencial corrompida de verdade.
        ]);
        const isPermanent = PERMANENT_CODES.has(statusCode);
        const sessionLabel = path.basename(this.authFolder);
        const reason = DisconnectReason[statusCode] || 'desconhecido';
        // 405 = o WhatsApp recusou a versão do cliente (ver getBaileysVersion). Esquece a versão
        // em cache pra próxima tentativa buscar a atual, e desiste em 5 tentativas (não 20): insistir
        // com versão recusada só soma logins rejeitados no mesmo IP.
        const clientOutdated = statusCode === 405;
        if (clientOutdated) invalidateBaileysVersion();
        const reconnectCap = clientOutdated ? 5 : MAX_CONSECUTIVE_FAILURES;

        console.warn(
          `[whatsapp:${sessionLabel}] conexão encerrada. statusCode=${statusCode} (${reason}) loggedOut=${loggedOut} isPermanent=${isPermanent}`
        );

        if (loggedOut) {
          // usuário deslogou pelo celular -> as credenciais salvas não servem mais
          // pra reconectar (o WhatsApp já encerrou essa sessão do lado dele).
          // Fica marcado aqui; requestFreshQr() é quem de fato gera um QR novo,
          // chamado a cada acesso à sessão (ver SessionManager.get()).
          this.loggedOut = true;
          console.warn('[whatsapp] sessão encerrada pelo usuário. Aguardando novo login via /qr.');
        } else if (isPermanent) {
          // NÃO apaga credenciais sozinho (diferente de loggedOut acima) —
          // sem certeza se é definitivo, e apagar seria destrutivo demais pra
          // uma decisão automática. Só para de insistir e marca visível pro
          // usuário (ver GET /instances, needsAttention) — precisa de ação
          // manual: reconectar de novo (botão) ou remover a instância.
          this.needsAttention = true;
          this.lastDisconnectReason = reason;
          console.error(
            `[whatsapp:${sessionLabel}] desconexão PERMANENTE (${reason}) — parando de reconectar sozinho, precisa de ação manual.`
          );
        } else if (!state.creds.me && !state.creds.registered) {
          // Sessão NUNCA pareada (ninguém escaneou o QR): não há o que
          // reconectar. Antes isto entrava no backoff abaixo e ficava
          // gerando QR novo pra sempre — medido em produção (2026-11-03):
          // 74 dos 90 sockets em loop eram desse tipo, saturando a CPU e
          // atrasando as conexões de quem já estava pareado. Só reinicia
          // quando alguém pedir o QR de novo (ver SessionManager.get).
          // `me` (e não `registered`) é o teste certo: `registered` só vira
          // true DEPOIS do reinício que o WhatsApp pede logo após o
          // pareamento (515), então usá-lo aqui quebraria pareamento novo.
          this.idleUnpaired = true;
          console.log(`[whatsapp:${sessionLabel}] QR expirou sem pareamento — aguardando alguém pedir um novo`);
        } else if (statusCode === DisconnectReason.restartRequired && this.lastQrDataUrl) {
          // QR acabou de ser escaneado (2026-11-25): o WhatsApp sempre pede este reinício (515)
          // pra concluir o pareamento, e o celular fica esperando na tela "conectando". Antes isto
          // caía na reconexão comum e ia pro FIM da fila de logins (~75 min no boot): o celular
          // desistia ("Não foi possível conectar") e a tela mostrava o QR velho em "Na fila".
          // Agora vai pra FRENTE da fila, sem backoff; o espaçamento entre logins continua valendo.
          this.lastQrDataUrl = null;
          console.log(`[whatsapp:${sessionLabel}] QR escaneado — reinício do pareamento (515) com prioridade`);
          if (this.scheduleStart) {
            if (!this.destroyed && this.sock === sock) this.scheduleStart(this, { priority: true });
          } else {
            this.start().catch((err) => console.error(`[whatsapp:${sessionLabel}] falha ao concluir pareamento:`, err.message));
          }
        } else if (this.consecutiveFailures + 1 >= reconnectCap) {
          // Teto de tentativas totais (não só de intervalo entre elas) —
          // achado 2026-09-30: sessões já pareadas um dia mas mortas/
          // inacessíveis (número trocado de aparelho, instância de teste
          // abandonada) caem sempre num código "temporário" (408 timeout),
          // nunca um dos PERMANENT_CODES acima, e ficavam reconectando pra
          // sempre a cada 5min — uma chegou a 142 tentativas (~11h+)
          // seguidas. Com dezenas de sessões assim ao mesmo tempo, é o
          // mesmo padrão de sobrecarga do incidente de sessões nunca
          // pareadas (ver sessions.js::startAllExisting), só que em runtime
          // em vez de no boot — não pegava naquela correção porque estas JÁ
          // tem creds.registered=true. Trata como PERMANENT_CODES: para de
          // insistir sozinho, marca precisando de atenção — não apaga nada
          // (decisão destrutiva demais pra automatizar; usuário decide
          // reconectar manualmente ou remover a instância).
          this.needsAttention = true;
          this.lastDisconnectReason = clientOutdated ? 'versão do WhatsApp recusada (405)' : 'timeout persistente';
          console.error(
            `[whatsapp:${sessionLabel}] ${reconnectCap} tentativas seguidas sem sucesso — parando de reconectar sozinho, precisa de ação manual.`
          );
        } else {
          // queda de conexão temporária (rede, timeout, etc) -> tenta
          // reconectar usando a sessão salva. Backoff crescente (não fixo em
          // 3s) — proteção contra qualquer código que eu não tenha previsto
          // como permanente também virar loop: 3s, 6s, 12s... até um teto de
          // 5min. Zera ao conectar com sucesso (ver connection === 'open'
          // acima), então uma queda isolada continua reconectando rápido.
          this.consecutiveFailures++;
          const backoffMs = Math.min(3000 * 2 ** (this.consecutiveFailures - 1), 5 * 60 * 1000);
          if (this.consecutiveFailures > 1) {
            console.warn(`[whatsapp:${sessionLabel}] tentativa ${this.consecutiveFailures}, próxima em ${Math.round(backoffMs / 1000)}s`);
          }
          // Variação aleatória (jitter) de até 30%: sem ela, todas as sessões
          // que caíram juntas (ex: reinício do servidor) tentam voltar juntas,
          // exatamente no mesmo segundo, e travam de novo.
          const jitteredMs = Math.round(backoffMs * (1 + Math.random() * 0.3));
          if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.scheduleStart) {
              // Na fila de logins; se alguém reiniciou a sessão no meio (this.sock mudou) não enfileira.
              if (!this.destroyed && this.sock === sock) this.scheduleStart(this);
              return;
            }
            this.start().catch((err) => console.error(`[whatsapp:${sessionLabel}] falha ao reconectar:`, err.message));
          }, jitteredMs);
        }
      }
    });

    // Ligações (2026-11-04). O DapZap não atende chamada (o Baileys não faz voz),
    // então quem liga só faz tocar o celular do vendedor — que muitas vezes nem vê.
    // Repassamos cada mudança da ligação (offer = tocando, accept, reject, timeout,
    // terminate) pra o servidor registrar na conversa e notificar. NÃO recusamos a
    // chamada: o vendedor ainda pode atender pelo celular. Ligação de grupo fica de fora.
    sock.ev.on('call', async (calls) => {
      for (const call of calls || []) {
        try {
          if (!call?.id || call.isGroup) continue;
          const phone = this._jidToPhone(call.callerPn || '') || (await this._resolveLidPhone(call.from || call.chatId));
          if (!phone) continue;
          this.emit('call', {
            phone,
            callId: call.id,
            status: call.status,
            isVideo: !!call.isVideo,
            offline: !!call.offline,
            createdAt: (call.date instanceof Date ? call.date : new Date()).toISOString(),
          });
        } catch (err) {
          console.error(`[whatsapp:${this.sessionId}] falha ao processar ligação:`, err.message);
        }
      }
    });

    this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
      // 'append' (2026-11-04): mensagens que o WhatsApp entrega fora do fluxo ao vivo
      // (enviadas pelo próprio celular, ou recuperadas depois de uma reconexão) eram
      // ignoradas e sumiam da conversa. Agora são salvas como histórico (sem
      // notificação), com prioridade — são poucas e recentes. Duplicata é ignorada.
      if (type !== 'notify' && type !== 'append') return;
      const asHistory = type === 'append';

      for (const m of messages) {
        const payload = await this._processIncomingMessage(m, asHistory ? { isHistory: true } : undefined);
        if (payload) {
          if (asHistory) payload.message.priority = true;
          this.emit('message', payload);
        }
      }
    });

    // Histórico de conversas que o próprio WhatsApp manda pro dispositivo —
    // com shouldSyncHistoryMessage sobrescrito acima (aceita todo syncType,
    // incluindo FULL), chega aqui o histórico de verdade, não só uma janela
    // curta recente. Isso significa: ao conectar uma instância NOVA (1º
    // pareamento), pode chegar de uma vez um volume grande de mensagens
    // antigas (semanas/meses) — normal, não é bug; o log abaixo mostra
    // quantas foram processadas por chamada, várias chamadas podem
    // acontecer em sequência até isLatest=true.
    // Reusa o mesmo `_processIncomingMessage` do caminho de mensagem nova
    // (mesmos filtros de status/grupo/newsletter/reação, mesma resolução de
    // telefone) — o dedupe por (conversation_id, wa_message_id) em
    // store.addMessage cobre sozinho o caso de a mesma mensagem chegar de
    // novo depois por messages.upsert.
    this.sock.ev.on('messaging-history.set', async ({ messages, contacts, syncType, isLatest }) => {
      // `contacts` é sempre um array (pode vir vazio) — nome de exibição de
      // cada contato do backfill. Processado ANTES das mensagens de
      // propósito: mensagens de histórico nunca trazem m.pushName (só
      // mensagens ao vivo trazem, ver _processIncomingMessage), então sem
      // isto uma instância nova ficava com N conversas "sem nome" até a
      // PRÓXIMA mensagem ao vivo de cada contato (podendo nunca acontecer)
      // — usuário reportou com print (sessão 2026-08-12, mesmo dia da Parte
      // CR/CS). Emite os nomes primeiro, assim quando as mensagens abaixo
      // criam a conversa (upsertContact, ver src/server.js onMessage) o
      // nome já pode estar disponível, dependendo da ordem de processamento
      // no consumidor — mas não é uma garantia forte, upsertContact tem que
      // funcionar OK dos dois lados de qualquer ordem (coalesce, não
      // sobrescreve com vazio).
      for (const c of contacts || []) {
        try {
          const info = await this._extractContactInfo(c);
          if (info) this.emit('contact', info);
        } catch (err) {
          console.error('[whatsapp] falha ao extrair nome de contato do histórico:', err.message);
        }
      }

      if (syncType === proto.HistorySync.HistorySyncType.ON_DEMAND) {
        console.log(`[conversations:sync] ${this.sessionId}: resposta do celular com ${messages?.length || 0} mensagens`);
      }
      if (!messages?.length) return;

      // Grupos: só as mais RECENTES de cada grupo (GROUP_HISTORY_MAX_PER_GROUP,
      // padrão 20) e no máximo GROUP_HISTORY_MAX_TOTAL (padrão 500) por conexão
      // — o histórico de grupo é enorme e o pedido foi "só as últimas".
      // Ordena por data (mais nova primeiro) pra a cota ser gasta com as mais
      // novas do lote, e descarta o excedente sem processar (sem consulta, sem
      // download). Tudo isto roda ANTES de entrar na fila abaixo, pra o lote
      // que fica esperando já estar enxuto.
      const groupMax = Number(process.env.GROUP_HISTORY_MAX_PER_GROUP ?? 20);
      const groupTotalMax = Number(process.env.GROUP_HISTORY_MAX_TOTAL ?? 500);
      const tsOf = (m) => Number(m.messageTimestamp?.low ?? m.messageTimestamp ?? 0);
      const ordered = [...messages].sort((a, b) => tsOf(b) - tsOf(a));
      const toProcess = [];
      for (const m of ordered) {
        const jid = m.key?.remoteJid || '';
        if (jid.endsWith('@g.us')) {
          const used = this.groupHistoryCount.get(jid) || 0;
          if (used >= groupMax || this.groupHistoryTotal >= groupTotalMax) continue;
          this.groupHistoryCount.set(jid, used + 1);
          this.groupHistoryTotal++;
        }
        toProcess.push(m);
      }
      toProcess.reverse(); // volta à ordem cronológica pra gravar na ordem natural

      // Orçamento de downloads de mídia deste lote (HISTORY_MEDIA_MAX_PER_EVENT,
      // padrão 30) — ver _processIncomingMessage. Medido em produção: ~12.000
      // downloads de mídia antiga em ~1h, quase todos falhando (link expirado).
      const mediaBudget = { left: Number(process.env.HISTORY_MEDIA_MAX_PER_EVENT ?? 50) };

      let saved = 0;
      // ON_DEMAND = resposta do botão "Sincronizar conversa" (poucas mensagens, alguém
      // esperando na tela): não entra na fila exclusiva de histórico nem na fila do
      // banco (ver message.priority em server.js).
      const onDemand = syncType === proto.HistorySync.HistorySyncType.ON_DEMAND;
      const processAll = async () => {
        let i = 0;
        for (const m of toProcess) {
          // Respiro pro event loop a cada 25 mensagens, senão um lote de 5.000
          // monopoliza o único thread e trava login/Chat de todo mundo.
          if (++i % 25 === 0) await yieldToEventLoop();
          const payload = await this._processIncomingMessage(m, { isHistory: true, mediaBudget });
          if (payload) {
            if (onDemand) payload.message.priority = true;
            this.emit('message', payload);
            saved++;
          }
        }
      };
      if (onDemand) await processAll();
      else await runHistoryExclusive(processAll);
      console.log(
        `[whatsapp] histórico recebido: ${saved}/${messages.length} mensagens processadas (syncType=${syncType}, isLatest=${isLatest})`
      );
    });

    // Confirmações de entrega/leitura de mensagens que NÓS enviamos (é isso
    // que vira o "✓✓ azul" na tela — ver tickIcon no frontend).
    //
    // Diferente do messages.upsert (onde o Baileys já decodifica e preenche
    // participantAlt/remoteJidAlt com o telefone real), este evento nasce do
    // recibo de entrega/leitura cru (handleReceipt, dentro do Baileys) e NUNCA
    // populam esses campos alt — só key.remoteJid, que pro sistema novo de LID
    // do WhatsApp pode vir como "<id>@lid" (um id interno, não o telefone).
    // Sem resolver isso, o telefone batia errado com o da conversa no banco
    // (updateMessageStatus não achava a linha) e o broadcast ia pro assunto
    // errado — o "✓✓ visualizado" nunca chegava na tela. Ver _resolveLidPhone.
    this.sock.ev.on('messages.update', async (updates) => {
      for (const u of updates) {
        // Mensagem editada ou apagada para todos (pelo contato, ou por nós no
        // celular). O Baileys traduz o protocolMessage nisto (ver process-message.js).
        try {
          const change = this._extractMessageChange(u);
          if (change) {
            const jid = u.key.remoteJid || '';
            const phone = jid.endsWith('@g.us')
              ? jid
              : await this._resolveLidPhone(u.key.remoteJidAlt || u.key.participantAlt || jid);
            if (phone) this.emit('messageChange', { phone, messageId: u.key.id, ...change });
            continue;
          }
        } catch (err) {
          console.error(`[whatsapp:${this.sessionId}] falha ao processar edição/exclusão:`, err.message);
        }
        const status = this._mapStatus(u.update?.status);
        if (!status || !u.key?.id) continue;
        const phoneSource =
          u.key.participantAlt || u.key.remoteJidAlt || u.key.participant || u.key.remoteJid;
        const phone = await this._resolveLidPhone(phoneSource);
        // Sem telefone resolvido, não dá pra saber qual conversa atualizar
        // (updateMessageStatus não teria com o que casar) — pula em vez de
        // emitir com `phone: null` (ver _resolveLidPhone).
        if (!phone) continue;
        this.emit('messageStatus', { phone, messageId: u.key.id, status });
      }
    });

    // "Digitando…"/"Gravando áudio…" do CONTATO (não da empresa) — só chega
    // pra quem o WhatsApp já mandou `presenceSubscribe` (ver subscribePresence,
    // chamado ao abrir uma conversa) e mesmo assim depende da privacidade de
    // cada contato: sem permissão, esse evento simplesmente nunca chega, sem
    // erro nenhum (best-effort, igual foto de perfil/grupos em comum).
    this.sock.ev.on('presence.update', ({ id, presences }) => {
      if (!id || id.endsWith('@g.us') || id.endsWith('@newsletter') || id.endsWith('@broadcast')) return;
      const info = presences?.[id] || Object.values(presences || {})[0];
      if (!info?.lastKnownPresence) return;
      this.emit('presence', { phone: this._jidToPhone(id), state: info.lastKnownPresence });
    });

    // Acumula contatos "vistos" pra estimativa de contagem no card da
    // instância (ver getContactCount) — Baileys só entrega incrementos
    // (upsert no sync inicial, update depois), nunca um total pronto.
    // Também aproveita a mesma lista pra emitir nome+telefone (ver
    // _extractContactInfo) — contacts.upsert dispara no sync inicial de uma
    // sessão já pareada há mais tempo (fora do backfill de histórico, que
    // tem sua própria lista de contacts dentro de messaging-history.set,
    // tratada abaixo), contacts.update em qualquer troca de nome depois.
    const trackContacts = (list) => {
      for (const c of list || []) {
        if (c?.id) this.contactIds.add(c.id);
        this._extractContactInfo(c)
          .then((info) => { if (info) this.emit('contact', info); })
          .catch((err) => console.error('[whatsapp] falha ao extrair nome de contato:', err.message));
      }
    };
    this.sock.ev.on('contacts.upsert', trackContacts);
    this.sock.ev.on('contacts.update', trackContacts);
  }

  // proto.WebMessageInfo.Status: ERROR=0, PENDING=1, SERVER_ACK=2 (enviado),
  // DELIVERY_ACK=3 (entregue), READ=4, PLAYED=5 (áudio/vídeo reproduzido).
  // code === 0 é WAMessageStatus.ERROR — o WhatsApp ACEITA a mensagem no
  // envio (sock.sendMessage nunca lança erro nesse caso) e só REJEITA depois,
  // de forma assíncrona, via este mesmo evento messages.update. O caso real
  // mais comum: "error 463: account restricted or missing tctoken for
  // contact" — o WhatsApp exige um token de privacidade antes de deixar
  // iniciar conversa NOVA com alguém que nunca falou com este número; some
  // sozinho depois que já existe uma conversa. Sem tratar isto, code===0
  // caía no `return null` (igual a "nenhum status relevante") e a rejeição
  // ficava invisível pro sistema inteiro — Campanha marcava sucesso mesmo
  // sem a mensagem nunca chegar de verdade (bug real, achado via log de
  // produção: msgId+telefone bateram exatos com os do "error 463").
  // messages.update -> { kind: 'edit', text } | { kind: 'revoke' } | null.
  _extractMessageChange(u) {
    if (!u?.key?.id || !u.update) return null;
    if ('message' in u.update && u.update.message === null && u.update.messageStubType === proto.WebMessageInfo.StubType.REVOKE) {
      return { kind: 'revoke' };
    }
    const edited = u.update.message?.editedMessage;
    if (edited) {
      const c = normalizeMessageContent(u.update.message) || {};
      const text = this._extractText(c)
        || c.imageMessage?.caption || c.videoMessage?.caption || c.documentMessage?.caption || null;
      if (text != null) return { kind: 'edit', text };
    }
    return null;
  }

  _mapStatus(code) {
    if (code == null) return null;
    if (code === 0) return 'failed';
    if (code >= 4) return 'read';
    if (code === 3) return 'delivered';
    if (code === 2) return 'sent';
    return null;
  }

  /**
   * Chamado a cada acesso à sessão (ver SessionManager.get()). Se a sessão não
   * estiver deslogada, não faz nada. Se estiver, apaga as credenciais salvas
   * (inválidas — o WhatsApp já encerrou essa sessão do lado dele; tentar
   * reconectar com elas só falha de novo) e reinicia do zero, o que gera um QR
   * Code novo para o usuário escanear.
   */
  async requestFreshQr() {
    if (!this.loggedOut) return;
    this.loggedOut = false;
    if (fs.existsSync(this.authFolder)) {
      fs.rmSync(this.authFolder, { recursive: true, force: true });
    }
    await this.start();
  }

  /**
   * Botão "Reconectar com QR Code" (2026-11-05): a sessão está caída (passou de
   * QR_UNLOCK_ATTEMPTS tentativas seguidas, ou parou de tentar) e a pessoa decidiu
   * parear de novo. Cancela a reconexão agendada, fecha o socket, APAGA as credenciais
   * e começa do zero com um QR novo — nunca fica com dois sockets da mesma sessão.
   * Não dá pra deslogar do lado do WhatsApp (o logout precisa do socket conectado): o
   * aparelho antigo continua na lista "Aparelhos conectados" do celular até a pessoa
   * remover; sem conexão, ele não recebe nada. Mensagens e histórico (banco) não mudam.
   */
  async forceFreshQr() {
    if (this.destroyed || this.status === 'online') return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // Espera um start() em andamento terminar: ele já leu as credenciais antigas e
    // criaria o socket com elas depois de a pasta ser apagada.
    for (let i = 0; this.starting && i < 150; i++) await new Promise((r) => setTimeout(r, 100));
    if (this.destroyed || this.status === 'online') return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._teardownSocket();
    await flushAuthWrites(3000); // gravação pendente do socket antigo não pode recriar o creds.json
    this.loggedOut = false;
    this.needsAttention = false;
    this.lastDisconnectReason = null;
    this.consecutiveFailures = 0;
    this.lastQrDataUrl = null;
    this.idleUnpaired = false;
    if (fs.existsSync(this.authFolder)) {
      fs.rmSync(this.authFolder, { recursive: true, force: true });
    }
    this.status = 'connecting';
    this.emit('status', this.status);
    await this.start();
  }

  /**
   * Decisão EXPLÍCITA do usuário (botão "Tentar reconectar" na tela de
   * Instâncias) de tentar de novo depois de uma desconexão marcada como
   * `needsAttention` (403/440/500 — ver connection.update). Diferente de
   * `requestFreshQr`: NÃO apaga as credenciais, tenta reconectar com o que
   * já está salvo (se o motivo real era temporário — ex: restrição de 48-72h
   * do WhatsApp que já passou — volta a funcionar sem precisar escanear QR
   * de novo). Se a sessão não estiver em `needsAttention`, não faz nada
   * (evita reiniciar uma sessão já saudável por engano). HANDOFF Parte CQ.
   */
  async retryManually() {
    if (!this.needsAttention) return;
    this.needsAttention = false;
    this.lastDisconnectReason = null;
    this.consecutiveFailures = 0;
    await this.start();
  }

  /**
   * Desconecta esse WhatsApp de vez — usado ao remover uma instância. Tenta
   * deslogar do lado do WhatsApp (some da lista "Aparelhos conectados" no
   * celular) e sempre apaga as credenciais salvas, mesmo se o logout falhar
   * (ex: já estava offline).
   */
  async disconnect() {
    // destroyed ANTES de tudo: impede reconexão agendada (ou start() em curso)
    // de recriar a pasta de credenciais que apagamos logo abaixo.
    this.destroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try {
      await this.sock?.logout();
    } catch (err) {
      console.error('[whatsapp] falha ao deslogar (limpando mesmo assim):', err.message);
    }
    this._teardownSocket();
    this.status = 'offline';
    if (fs.existsSync(this.authFolder)) {
      fs.rmSync(this.authFolder, { recursive: true, force: true });
    }
  }

  /**
   * `replyTo` (opcional) — `{ id, fromMe, text, type }` da mensagem sendo
   * citada (ver store.getMessageForReply). Reconstruímos só o suficiente pro
   * Baileys montar o "balão citado": não guardamos a mensagem original do
   * WhatsApp (protobuf completo), só os campos que já persistimos mesmo.
   */
  async sendMessage(phone, text, replyTo, messageId, { forwarded = false } = {}) {
    // `messageId` vem do Chat (mesmo id em toda tentativa de envio da mesma
    // mensagem — ver newMessageId em chat.html). Se já foi enviada (ou está
    // sendo) com esse id, devolve o mesmo resultado em vez de mandar de novo:
    // cobre o caso do pedido que estourou o tempo no processo principal
    // enquanto este worker ainda enviava, e o reenvio chega depois (2026-11-04,
    // mensagens duplicadas no reenvio).
    if (messageId) {
      const prev = this._sendsById?.get(messageId);
      if (prev) return prev;
    }
    const run = (async () => {
      if (this.status !== 'online') {
        throw new Error('WhatsApp não está conectado no momento');
      }
      const jid = this._phoneToJid(phone);
      const options = {};
      if (replyTo) options.quoted = this._buildQuoted(jid, replyTo);
      if (messageId) options.messageId = messageId;
      const content = forwarded ? { text, contextInfo: FORWARDED_CONTEXT } : { text };
      const result = await this.sock.sendMessage(jid, content, options);
      return {
        id: result.key.id,
        text,
        direction: 'out',
        status: 'sent',
        createdAt: new Date().toISOString(),
      };
    })();
    if (messageId) {
      if (!this._sendsById) this._sendsById = new Map();
      if (this._sendsById.size >= 500) this._sendsById.delete(this._sendsById.keys().next().value);
      this._sendsById.set(messageId, run);
      run.catch(() => this._sendsById.delete(messageId)); // falhou antes de enviar: pode tentar de novo
    }
    return run;
  }

  /**
   * Pede ao CELULAR as últimas mensagens de UMA conversa (histórico sob demanda do
   * WhatsApp). `anchor` é a mensagem mais recente que já temos dela
   * ({ id, fromMe, createdAt }): o celular devolve até `count` mensagens anteriores a
   * ela, que chegam depois pelo evento de histórico (syncType ON_DEMAND) e são gravadas
   * com dedupe — então só o que faltava aparece de novo. O celular precisa estar online.
   */
  async syncConversation(phone, anchor, count = 50) {
    if (this.status !== 'online' || !this.sock) throw new Error('WhatsApp não está conectado no momento');
    if (!anchor?.id) throw new Error('conversa sem mensagens para usar de referência');
    const pnJid = this._phoneToJid(phone);
    // Timestamp EXATO da mensagem-âncora, em ms (1º teste em produção, 2026-11-04, com
    // ts+1 e só o JID de telefone: 4 pedidos, nenhuma resposta do celular).
    const ts = new Date(anchor.createdAt).getTime() || Date.now();
    const n = Math.min(Math.max(count, 10), 50); // o WhatsApp aceita no máximo 50 por pedido
    // A conversa no celular pode estar indexada pelo LID do contato (endereçamento novo
    // do WhatsApp), não pelo telefone — pede pelos dois quando houver LID.
    const jids = [pnJid];
    try {
      const lid = await this.sock.signalRepository?.lidMapping?.getLIDForPN?.(pnJid);
      if (lid && lid !== pnJid) jids.push(lid);
    } catch { /* sem mapeamento: só o telefone */ }
    for (const jid of jids) {
      await this.sock.fetchMessageHistory(n, { remoteJid: jid, fromMe: !!anchor.fromMe, id: anchor.id }, ts);
    }
    console.log(`[conversations:sync] ${this.sessionId}: pedido ao celular (${jids.join(' + ')}, âncora ${anchor.id} ${anchor.createdAt}, ${n} msgs)`);
    return { requested: true };
  }

  _buildQuoted(jid, replyTo) {
    return {
      key: { remoteJid: jid, id: replyTo.id, fromMe: !!replyTo.fromMe },
      message: { conversation: replyTo.text || `[${replyTo.type || 'mensagem'}]` },
    };
  }

  /**
   * Reage (ou remove a reação, com `emoji` vazio/null) a uma mensagem já
   * existente na conversa. `fromMe` precisa indicar quem enviou a mensagem
   * ORIGINAL (não quem está reagindo agora) — é assim que o Baileys monta a
   * `key` de referência.
   */
  async sendReaction(phone, messageId, emoji, fromMe) {
    if (this.status !== 'online') {
      throw new Error('WhatsApp não está conectado no momento');
    }
    const jid = this._phoneToJid(phone);
    await this.sock.sendMessage(jid, {
      react: { text: emoji || '', key: { remoteJid: jid, id: messageId, fromMe: !!fromMe } },
    });
  }

  /**
   * Edita o texto de uma mensagem NOSSA já enviada (o WhatsApp só aceita até 15
   * min depois do envio — a rota confere antes). Quem recebe vê "Editada".
   */
  async editMessage(phone, messageId, text) {
    if (this.status !== 'online') {
      throw new Error('WhatsApp não está conectado no momento');
    }
    const jid = this._phoneToJid(phone);
    await this.sock.sendMessage(jid, { text, edit: { remoteJid: jid, id: messageId, fromMe: true } });
  }

  /**
   * Apaga para todos uma mensagem NOSSA (o WhatsApp aceita até ~2 dias depois do
   * envio). Quem recebe vê "Mensagem apagada".
   */
  async deleteMessage(phone, messageId) {
    if (this.status !== 'online') {
      throw new Error('WhatsApp não está conectado no momento');
    }
    const jid = this._phoneToJid(phone);
    await this.sock.sendMessage(jid, { delete: { remoteJid: jid, id: messageId, fromMe: true } });
  }

  /**
   * Avisa o contato que a empresa está "digitando…" (`state: 'composing'`),
   * "gravando áudio…" (`'recording'`) ou parou (`'paused'`) — o mesmo
   * indicador que aparece quando uma pessoa de verdade está escrevendo no
   * WhatsApp dela. Puramente ao vivo (não fica salvo em lugar nenhum); se a
   * sessão não estiver online, simplesmente não faz nada (não é um erro
   * grave o suficiente pra travar a digitação de quem está atendendo).
   */
  async sendPresence(phone, state) {
    if (this.status !== 'online' || !this.sock) return;
    try {
      await this.sock.sendPresenceUpdate(state, this._phoneToJid(phone));
    } catch (err) {
      console.error('[whatsapp] falha ao enviar presença:', err.message);
    }
  }

  /**
   * Pede pro WhatsApp avisar (evento 'presence.update' do Baileys, repassado
   * como 'presence' por esta classe) quando esse contato começar a digitar
   * ou gravar áudio — sem isso, a sessão nunca recebe presença de ninguém.
   * Best-effort: o contato pode ter essa informação bloqueada por
   * privacidade, e nesse caso o pedido não dá erro nenhum — só nunca chega
   * evento nenhum depois.
   */
  async subscribePresence(phone) {
    if (this.status !== 'online' || !this.sock) return;
    try {
      await this.sock.presenceSubscribe(this._phoneToJid(phone));
    } catch (err) {
      console.error('[whatsapp] falha ao inscrever presença:', err.message);
    }
  }

  /**
   * Envia imagem, áudio, vídeo ou documento. `type` é 'image' | 'audio' |
   * 'video' | 'document'; `buffer` são os bytes do arquivo; `mimetype` vem
   * do arquivo original (ex: 'image/jpeg', 'audio/mpeg', 'video/mp4',
   * 'application/pdf'). Áudio vai como arquivo normal (não como nota de
   * voz/PTT). `fileName` só se aplica a 'document' (PDF, PPT, DOCX etc. —
   * anexo genérico que o WhatsApp não sabe renderizar como mídia embutida,
   * então mostra um cartão com nome + ícone do arquivo).
   *
   * Devolve também `buffer`/`mimetype` (que podem ter sido convertidos, ver
   * áudio abaixo) para quem chamou salvar exatamente os bytes que foram
   * realmente enviados.
   */
  async sendMedia(phone, { type, buffer, mimetype, caption, fileName, replyTo, forwarded = false }) {
    if (this.status !== 'online') {
      throw new Error('WhatsApp não está conectado no momento');
    }

    let outBuffer = buffer;
    let outMimetype = mimetype;

    if (type === 'audio') {
      // O WhatsApp só entrega/reproduz áudio em OGG/Opus (mesmo formato das
      // notas de voz nativas). Áudio gravado no navegador (webm/opus, via
      // MediaRecorder) ou em outros formatos é aceito no upload mas não chega
      // a aparecer/tocar no destinatário sem essa conversão.
      outBuffer = await convertToOggOpus(buffer);
      outMimetype = 'audio/ogg; codecs=opus';
    }

    const jid = this._phoneToJid(phone);
    const content =
      type === 'image'
        ? { image: outBuffer, mimetype: outMimetype, caption: caption || undefined }
        : type === 'video'
        ? { video: outBuffer, mimetype: outMimetype, caption: caption || undefined }
        : type === 'document'
        ? { document: outBuffer, mimetype: outMimetype, fileName: fileName || 'arquivo', caption: caption || undefined }
        // ptt: true = enviado como nota de voz (o formato que o WhatsApp espera pra
        // OGG/Opus). Como "arquivo de áudio" (ptt: false) parte dos celulares não
        // consegue baixar/abrir o OGG. Duração e forma de onda o Baileys calcula.
        : { audio: outBuffer, mimetype: outMimetype, ptt: true };
    if (forwarded) content.contextInfo = FORWARDED_CONTEXT;
    const options = replyTo ? { quoted: this._buildQuoted(jid, replyTo) } : undefined;
    const result = await this.sock.sendMessage(jid, content, options);
    return {
      id: result.key.id,
      direction: 'out',
      status: 'sent',
      createdAt: new Date().toISOString(),
      buffer: outBuffer,
      mimetype: outMimetype,
    };
  }

  /**
   * Cria um grupo de WhatsApp de verdade (não é a "lista" de contatos da
   * Campanha — é um grupo do WhatsApp mesmo, com JID "xxxxx@g.us"). Depois de
   * criado, mandar mensagem pra esse JID (via sendMessage/sendMedia, usando o
   * id do grupo no lugar do telefone) entrega UMA mensagem que o próprio
   * WhatsApp distribui a todos os participantes.
   */
  async createGroup(name, phones) {
    if (this.status !== 'online') {
      throw new Error('WhatsApp não está conectado no momento');
    }
    const jids = phones.map((p) => this._phoneToJid(p));
    const metadata = await this.sock.groupCreate(name, jids);
    return {
      id: metadata.id,
      name: metadata.subject || name,
      participantCount: metadata.participants?.length ?? jids.length,
    };
  }

  /**
   * Promove um participante já no grupo a admin (ex: gatilho de grupo por
   * etapa do negócio, src/dealGroupTrigger.js, que promove o número fixo do
   * escritório). Quem CRIA o grupo (esta própria instância, ver
   * createGroup acima) já nasce admin automaticamente — isto é só para
   * promover alguém ALÉM do criador.
   */
  async promoteParticipant(groupId, phone) {
    if (this.status !== 'online') {
      throw new Error('WhatsApp não está conectado no momento');
    }
    const jid = this._phoneToJid(phone);
    await this.sock.groupParticipantsUpdate(groupId, [jid], 'promote');
  }

  /**
   * Telefones dos participantes de um grupo (usado pra achar "grupos em
   * comum" com um contato, no painel de detalhes do Chat). Mesma questão de
   * LID já conhecida deste projeto (ver diagnóstico do bug de recebimento no
   * HANDOFF) — aqui o Baileys já resolve isso sozinho: cada participante
   * (`GroupParticipant extends Contact`) tem `id` (formato preferido, pode
   * ser `@lid`) e opcionalmente `phoneNumber` (formato `@s.whatsapp.net`,
   * com o telefone de verdade) — igual ao par `participant`/`participantAlt`
   * já usado pra mensagens. Sem `phoneNumber` (participante só com LID e sem
   * essa info disponível), esse participante simplesmente não aparece na
   * lista devolvida — best-effort, não uma garantia de achar todo mundo.
   */
  async getGroupParticipantPhones(groupId) {
    if (this.status !== 'online' || !this.sock) return [];
    try {
      const metadata = await this.sock.groupMetadata(groupId);
      return (metadata.participants || [])
        .map((p) => this._jidToPhone(p.phoneNumber || p.id))
        .filter((phone) => phone);
    } catch {
      return [];
    }
  }

  /**
   * URL da foto de perfil do contato (ou grupo). Devolve null se a sessão não
   * estiver online, o contato não existir, ou a privacidade dele bloquear a
   * própria foto pra nós — tudo tratado como "sem foto", não como erro.
   */
  async getProfilePicture(phone) {
    if (this.status !== 'online' || !this.sock) return null;
    try {
      const jid = this._phoneToJid(phone);
      return await this.sock.profilePictureUrl(jid, 'image');
    } catch {
      return null;
    }
  }

  // ----- helpers de formato -----

  _phoneToJid(phone) {
    const raw = String(phone);
    if (raw.includes('@')) return raw; // já é um JID pronto (grupo "@g.us" ou usuário "@s.whatsapp.net")
    const digits = raw.replace(/\D/g, '');
    return `${digits}@s.whatsapp.net`;
  }

  // O JID pode vir com um sufixo de dispositivo ("<telefone>:0@...", "...:12@...")
  // — sem remover isso, o telefone salvo não batia com o da conversa no banco
  // (ex: "5521965628397:0" ≠ "5521965628397"), e updateMessageStatus nunca
  // encontrava a linha pra atualizar. Confirmado no log: era exatamente essa
  // a causa do "✓✓ visualizado" nunca aparecer.
  _jidToPhone(jid) {
    return (jid || '').split('@')[0].split(':')[0];
  }

  // Resolve um JID "<id>@lid" (sistema novo de identificador do WhatsApp,
  // usado quando não há participantAlt/remoteJidAlt disponível — ver
  // messages.update acima) pro telefone de verdade, via o mapeamento
  // LID<->PN que o próprio Baileys mantém internamente.
  //
  // Devolve `null` (não o id cru do LID) quando não consegue resolver —
  // até 2026-08-12 caía de volta pro id cru (`_jidToPhone(jid)`), que faz
  // sentido pra um "telefone temporariamente ilegível" só enquanto isso
  // vira uma linha isolada de mensagem estranha, mas viesse a ser tratado
  // como telefone de verdade (salvo em `messages.phone`, ou upsertado como
  // CONTATO desde o sync automático — HANDOFF Parte CO) e o resultado é um
  // "contato" com um ID interno de 12-15 dígitos no lugar do telefone —
  // exatamente o que apareceu na tela de Contatos como várias linhas "sem
  // nome" com números sem relação nenhuma com WhatsApp de verdade. Quem
  // chama esta função precisa tratar `null` explicitamente (descartar a
  // mensagem/pular o upsert), nunca assumir que sempre vem uma string.
  async _resolveLidPhone(jid) {
    if (!jid) return null;
    if (!jid.endsWith('@lid')) return this._jidToPhone(jid) || null;
    // Socket já fechado (a nova tentativa de 1,5 s/4 s caiu depois de uma queda):
    // sem mapeamento disponível, não é erro — 81 logs/h em produção (2026-11-05).
    if (!this.sock?.signalRepository?.lidMapping) return null;
    try {
      const pn = await this.sock.signalRepository.lidMapping.getPNForLID(jid);
      if (pn) return this._jidToPhone(pn) || null;
    } catch (err) {
      console.error('[whatsapp] falha ao resolver LID->telefone:', err.message);
    }
    // Ainda não temos o mapeamento LID->telefone pra este contato — melhor
    // não processar agora (a próxima mensagem tenta de novo) do que salvar
    // com um telefone errado que nunca mais seria corrigido sozinho.
    return null;
  }

  // Nome + telefone resolvido a partir de um objeto Contact do Baileys —
  // usado tanto pelos eventos ao vivo (contacts.upsert/update) quanto pelos
  // `contacts` que vêm dentro de messaging-history.set (backfill). Precisa
  // existir porque mensagens de HISTÓRICO nunca trazem m.pushName (só
  // mensagens ao vivo trazem — ver _processIncomingMessage), então sem ler
  // esta lista separada as 5+ primeiras conversas de um pareamento novo
  // ficavam com nome null pra sempre (usuário reportou com print, sessão
  // 2026-08-12 — mesmo dia da Parte CR/CS).
  //
  // Contact.id vem em formato jid OU lid (preferencialmente jid, por doc do
  // próprio Baileys) — reaproveita _resolveLidPhone, que já trata os dois
  // casos. Contact.phoneNumber (formato PN dedicado) é preferido quando
  // presente por evitar uma resolução de LID a mais, mas nem sempre vem
  // preenchido.
  //
  // Nome: prioriza `notify` (nome que o PRÓPRIO contato definiu no WhatsApp
  // dele — mesmo significado de m.pushName em mensagem ao vivo, mantém
  // consistência) sobre `name` (nome que nós/o dono do número salvou na
  // agenda dele — mais raro de vir preenchido via Web, mas serve de
  // fallback). Devolve `{ phone, name } | null` — null quando não sobra
  // nome nenhum pra extrair (não vale a viagem ao banco só pra não mudar
  // nada) ou quando o telefone não resolve (mesmo critério de descarte de
  // _resolveLidPhone).
  async _extractContactInfo(contact) {
    if (!contact) return null;
    const name = contact.notify || contact.name || null;
    if (!name) return null;
    const phone = contact.phoneNumber
      ? this._jidToPhone(contact.phoneNumber) || null
      : await this._resolveLidPhone(contact.id);
    if (!phone) return null;
    return { phone, name };
  }

  // Wrapper PÚBLICO de _resolveLidPhone pensado pro diagnóstico de conversas
  // antigas com telefone LID cru salvo (HANDOFF Parte CP) — recebe só o
  // NÚMERO do LID (sem "@lid", que é como ficou salvo em conversations.phone
  // desde antes da correção), reconstrói o JID e tenta resolver. Só leitura,
  // não muda nada no socket/sessão. `null` = não foi possível resolver ainda
  // (mesma semântica de _resolveLidPhone).
  async resolveLidToPhone(lidNumber) {
    if (!this.sock || this.status !== 'online') return null;
    return this._resolveLidPhone(`${lidNumber}@lid`);
  }

  // Normaliza UMA mensagem crua do Baileys pro formato que o resto da
  // aplicação consome (mesmo payload de `this.emit('message', ...)`) —
  // usado tanto por `messages.upsert` (mensagem em tempo real) quanto por
  // `messaging-history.set` (histórico). Devolve `null` quando a mensagem
  // deve ser descartada (status, grupo, newsletter, reação, sem conteúdo).
  //
  // `isHistory: true` muda só o tratamento de falha ao baixar mídia: mensagem
  // nova sem mídia seria uma notificação incompleta (descarta, como sempre
  // foi), mas mensagem antiga sem mídia (link do CDN do WhatsApp expirado,
  // comum em histórico) ainda tem valor — mantém o texto/legenda em vez de
  // jogar a mensagem toda fora.
  async _processIncomingMessage(m, { isHistory = false, mediaBudget = null } = {}) {
    if (!m.message) return null;

    // Status/Stories do WhatsApp (remoteJid "status@broadcast") — quando
    // o número conectado consegue ver o Status de um contato, o Baileys
    // entrega isso aqui igual a uma mensagem normal, com `participant`
    // identificando quem postou. Sem esse descarte, o Status virava uma
    // "mensagem" de verdade salva na conversa 1:1 daquele contato (uma
    // foto/vídeo que a pessoa nunca mandou pra ninguém, só postou no
    // Status dela). Descarta e segue, sem gravar nada.
    if (isJidBroadcast(m.key.remoteJid)) return null;

    // Mensagem de GRUPO (remoteJid termina em "@g.us") — decisão do
    // usuário depois de ver que, mesmo isolando numa conversa própria e
    // já arquivada (primeira tentativa de correção), o conteúdo do
    // grupo continuava fisicamente salvo no banco (visível direto pelo
    // Table Editor do Supabase) — o que ele não quer de jeito nenhum.
    // Descarta por completo, mesmo tratamento do Status acima. Efeito
    // colateral aceito: a funcionalidade de "criar grupo" (ver
    // createGroup()) continua criando/enviando pro grupo normalmente,
    // só que respostas de quem está no grupo não aparecem em lugar
    // nenhum do CRM — só a mensagem enviada pela própria empresa (que
    // segue outro caminho, sendMessage/sendMedia, não passa por aqui).
    //
    // EXCEÇÃO (2026-08-20): grupos "de card" (criados pela feature de
    // Negócio — aba DapZap do card, ver src/routes/cardGroup.js,
    // wa_groups.source='card') SÃO processados normalmente — decisão do
    // usuário, esse conteúdo precisa aparecer na conversa dentro do
    // card. Qualquer outro grupo (manual, POST /groups da tela
    // Contatos/Chat) continua descartando, sem nenhuma mudança.
    //
    // MUDANÇA DE POLÍTICA (2026-11-03, decisão do usuário — colaboradores
    // precisam dos grupos que já existem no WhatsApp): por padrão, TODO grupo
    // passa a ser salvo (GROUP_MESSAGES_MODE=all). Reverte, de propósito, o
    // descarte total de julho/2026 (HANDOFF Parte S), que existia por
    // privacidade — o conteúdo de grupo agora fica no banco do CRM e visível
    // a quem tem acesso à instância. GROUP_MESSAGES_MODE=card_only volta
    // EXATAMENTE ao comportamento anterior (só grupo de card), sem mudar
    // código. Pra grupo comum (não-card): não baixa mídia pesada, histórico é
    // limitado às mais recentes e não gera notificação (ver abaixo/server.js).
    const isGroupMsg = (m.key.remoteJid || '').endsWith('@g.us');
    const isCard = isGroupMsg ? await this.isCardGroup(m.key.remoteJid) : false;
    const groupsOpen = (process.env.GROUP_MESSAGES_MODE || 'all').toLowerCase() !== 'card_only';
    if (isGroupMsg && !isCard && !groupsOpen) return null;
    const isPlainGroup = isGroupMsg && !isCard; // grupo comum (não criado pelo card de negócio)

    // Canal do WhatsApp (remoteJid termina em "@newsletter") — posts de
    // canais seguidos (ex: ESPN Brasil, Netflix Brasil) chegam pelo mesmo
    // evento messages.upsert, igual Status e grupo. Não é conversa com
    // cliente nenhum, então descarta por completo também.
    if (isJidNewsletter(m.key.remoteJid)) return null;

    // Mensagens de SISTEMA da própria Meta (avisos genéricos tipo "Conheça
    // o WhatsApp Business"/"Salve notas privadas..." — mandadas uma vez a
    // toda conta Business, sem remetente real). Não são conversa com
    // ninguém: chegam com key.remoteJid vazio/inválido, então
    // _resolveLidPhone (abaixo) nunca acha um telefone e o resultado virava
    // uma "conversa" fantasma com phone="0" (HANDOFF Parte CP — achado ao
    // investigar contatos fantasma de LID, causa raiz diferente daquela).
    // wa_message_id é o MESMO em toda conta que recebe (não é gerado por
    // instância) — filtro por id fixo é mais confiável que tentar inferir
    // "remetente vazio" de outro jeito.
    const SYSTEM_MESSAGE_IDS = new Set(['1484720636734891-1', '785376054348615-1']);
    if (SYSTEM_MESSAGE_IDS.has(m.key.id)) return null;

    // Conteúdo "de verdade" da mensagem. O WhatsApp embrulha muita coisa:
    // documento com legenda (documentWithCaptionMessage), conversa com mensagens
    // temporárias (ephemeralMessage), visualização única (viewOnceMessage*). Sem
    // desembrulhar, essas mensagens não tinham texto nem mídia e sumiam (2026-11-05).
    // Status postado em grupo continua de fora, como o Status comum (acima).
    if (m.message.groupStatusMessage || m.message.groupStatusMessageV2) return null;
    const content = normalizeMessageContent(m.message);
    if (!content) return null;

    // Reação (emoji) a uma mensagem existente — não é uma mensagem nova,
    // é um "ponteiro" pra mensagem original (reactionMessage.key.id).
    // `text` vazio significa que a reação foi removida.
    if (content.reactionMessage) {
      const r = content.reactionMessage;
      if (!r.key?.id) return null;
      const phoneSource = m.key.participantAlt || m.key.remoteJidAlt || m.key.participant || m.key.remoteJid;
      this.emit('reaction', {
        phone: this._jidToPhone(phoneSource),
        targetId: r.key.id,
        emoji: r.text || null,
        direction: m.key.fromMe ? 'out' : 'in',
      });
      return null;
    }

    // Não filtramos fromMe aqui: mensagens enviadas pelo próprio usuário direto
    // do celular (fora do widget) também chegam como fromMe:true, e precisam
    // ser salvas. As que já foram enviadas via sendMessage()/sendMedia() também
    // passam por aqui (o WhatsApp ecoa a própria mensagem enviada) — o dedupe
    // por id em store.addMessage evita salvar/mostrar elas duas vezes.

    // O WhatsApp novo entrega o remetente/destinatário como "<id>@lid" (sistema LID).
    // Nesta versão do Baileys, o telefone real vem em key.participantAlt
    // (mensagem de grupo) ou key.remoteJidAlt (conversa direta) — os campos
    // key.senderPn/participantPn documentados não existem nesta versão.
    // Mensagem de grupo (não-card) já foi descartada acima, então
    // participant* aqui só apareceria num caso estranho fora do fluxo de
    // grupo de card (não deveria acontecer na prática). Mas esse caso
    // "estranho" acontece na prática com frequência (LID sem alt
    // disponível ainda) — por isso passa por _resolveLidPhone (mesmo
    // helper já usado em messages.update acima), que tenta o mapeamento
    // LID->telefone real via o próprio Baileys antes de aceitar o id cru.
    // Sem isso, um contato com LID ainda não mapeado virava uma "mensagem"
    // salva com o ID interno do WhatsApp no lugar do telefone (12-15
    // dígitos, sem relação com o número de verdade) — e, desde o sync
    // automático de contatos (HANDOFF Parte CO), isso passou a criar um
    // contato fantasma "sem nome" também, não só uma mensagem estranha.
    let phone;
    let senderPhone = null;
    let senderName = null;
    if (isGroupMsg) {
      // Grupo de card (única forma de chegar aqui com isGroupMsg=true, ver
      // acima): a IDENTIDADE DA CONVERSA é o JID DO GRUPO (mesmo "phone"
      // usado nas rotas de envio/histórico, ver db/schema.sql:419-421),
      // NUNCA o participante — senão cada pessoa que fala no grupo criaria
      // uma "conversa" própria, em vez de todas caírem na conversa do
      // grupo. Quem mandou DENTRO do grupo fica em senderPhone/senderName,
      // separado (grupo tem N remetentes possíveis; DM sempre teve só 1).
      // Mensagem que o PRÓPRIO usuário mandou do celular num grupo costuma vir
      // sem `participant` — o remetente é a própria conta.
      const participantSource = m.key.participantAlt || m.key.participant || (m.key.fromMe ? this.sock?.user?.id : null);
      // Sem remetente identificável dentro do grupo, não dá pra saber quem
      // mandou — descarta em vez de salvar sem essa informação.
      if (!participantSource) return null;
      // Se o LID não resolver pra telefone, cai no id cru (só dígitos) em vez
      // de null: senderPhone vazio faria o servidor tratar a mensagem como DM
      // e criar um "contato" com o JID do grupo (ver onMessage, isGroupMsg).
      senderPhone = (await this._resolveLidPhone(participantSource)) || String(participantSource).split('@')[0].split(':')[0];
      senderName = m.key.fromMe ? null : m.pushName || null;
      phone = m.key.remoteJid;
    } else {
      const phoneSource = m.key.participantAlt || m.key.remoteJidAlt || m.key.participant || m.key.remoteJid;
      phone = await this._resolveLidPhone(phoneSource);
      // O mapeamento LID->telefone às vezes chega segundos depois da mensagem
      // (2026-11-04): antes a mensagem era descartada na hora, sem registro. Agora
      // tenta mais 2 vezes (1,5 s e 4 s) só pra mensagem AO VIVO e loga se ainda
      // assim não resolver.
      if (!phone && !isHistory && String(phoneSource).endsWith('@lid')) {
        for (const wait of [1500, 4000]) {
          await new Promise((r) => setTimeout(r, wait));
          phone = await this._resolveLidPhone(phoneSource);
          if (phone) break;
        }
        if (!phone) {
          console.warn(`[whatsapp:${this.sessionId}] mensagem descartada: contato ${phoneSource} sem telefone mapeado (id ${m.key.id}, fromMe=${!!m.key.fromMe})`);
        }
      }
    }
    // Sem telefone resolvido, não tem conversa/contato pra associar — mesma
    // decisão de grupo/status/newsletter acima: descarta em vez de salvar
    // com um id interno no lugar do telefone (ver _resolveLidPhone). A
    // mensagem original continua no WhatsApp; se o mapeamento LID->telefone
    // resolver depois, a PRÓXIMA mensagem dessa conversa já vem certa.
    if (!phone) return null;

    const media = this._extractMediaInfo(content);
    // Cartão de contato compartilhado (vCard) — vira type 'contact', com o texto
    // "Nome\n+55..." (uma linha por telefone). Texto legível de propósito: prévia,
    // notificação, exportação e IA continuam funcionando sem tratamento especial.
    const contactText = media ? null : this._extractContactCard(content);
    let text = media ? media.caption : contactText || this._extractText(content);
    let mediaUrl = null;
    let mimetype = null;

    // Grupo comum: guarda só o texto/legenda, com um marcador do tipo ("[vídeo]"),
    // sem baixar o arquivo — grupo movimentado geraria milhares de downloads e
    // uploads pro Storage (CPU, banda, custo) e, no histórico, centenas de uma
    // vez. Imagem, áudio e documento ao VIVO continuam sendo baixados (é o que as
    // pessoas esperam ver; documento entrou em 2026-11-05 — aparecia só "[document]");
    // GROUP_MEDIA_TYPES ajusta (ex: "image,audio,document,video").
    const groupMediaTypes = (process.env.GROUP_MEDIA_TYPES || 'image,audio,document').split(',').map((t) => t.trim()).filter(Boolean);
    const skipMedia = isPlainGroup && media && (isHistory || !groupMediaTypes.includes(media.type));
    // Mídia de HISTÓRICO (qualquer conversa): só baixa se for recente
    // (HISTORY_MEDIA_MAX_AGE_DAYS, padrão 2 — o link do CDN do WhatsApp de
    // mídia antiga quase sempre já expirou e o download só falha, depois de
    // gastar rede e memória) e enquanto houver orçamento no lote. Fora disso
    // mantém só o texto/legenda, igual já acontecia quando o download falhava.
    let skipOldHistoryMedia = false;
    if (isHistory && media && !skipMedia) {
      const ageLimitMs = Number(process.env.HISTORY_MEDIA_MAX_AGE_DAYS ?? 5) * 86400 * 1000;
      const tsMs = Number(m.messageTimestamp?.low ?? m.messageTimestamp ?? 0) * 1000;
      const tooOld = tsMs > 0 && Date.now() - tsMs > ageLimitMs;
      const noBudget = mediaBudget && mediaBudget.left <= 0;
      if (tooOld || noBudget) skipOldHistoryMedia = true;
      else if (mediaBudget) mediaBudget.left--;
    }
    if (skipMedia) {
      const label = { audio: 'áudio', image: 'imagem', video: 'vídeo', document: 'documento' }[media.type] || media.type;
      text = [`[${label}]`, media.fileName, media.caption].filter(Boolean).join(' ');
    } else if (skipOldHistoryMedia) {
      // sem download: fica só a legenda (se não tiver, a mensagem é descartada abaixo, como já era)
    } else if (media && media.fileLength > MEDIA_MAX_BYTES) {
      // Acima do limite do Storage (25 MB): o upload falharia de qualquer jeito, e
      // baixar o arquivo inteiro pra memória do worker é caro. Fica o aviso na conversa.
      const label = { audio: 'áudio', image: 'imagem', video: 'vídeo', document: 'documento' }[media.type] || media.type;
      const mb = Math.round(media.fileLength / 1024 / 1024);
      text = [`[${label} de ${mb} MB, grande demais para o DapZap — abra no celular]`, media.fileName, media.caption].filter(Boolean).join(' ');
    } else if (media) {
      try {
        const buffer = await downloadMediaMessage(m, 'buffer', {});
        mediaUrl = await saveMedia(this.sessionId, m.key.id, buffer, media.mimetype);
        mimetype = media.mimetype;
      } catch (err) {
        if (!isHistory) {
          // Antes a mensagem AO VIVO inteira era descartada aqui (sumia da conversa,
          // inclusive a legenda). Agora fica um marcador com o nome do arquivo.
          console.error(`[whatsapp:${this.sessionId}] falha ao baixar/salvar mídia recebida (${media.type} ${media.mimetype || '?'}, id ${m.key.id}):`, err.message);
          const label = { audio: 'áudio', image: 'imagem', video: 'vídeo', document: 'documento' }[media.type] || media.type;
          text = [`[${label} não disponível — abra no celular]`, media.fileName, media.caption].filter(Boolean).join(' ');
        } else {
          console.warn(
            '[whatsapp] mídia histórica indisponível (link do WhatsApp provavelmente expirado), salvando só o texto/legenda:',
            err.message
          );
        }
      }
    }

    // Mídia de HISTÓRICO que não foi baixada (antiga demais, fora do orçamento do
    // lote ou link expirado) e sem legenda: antes a mensagem INTEIRA era
    // descartada, e na conversa sumiam áudios/fotos no meio do diálogo (caso
    // reportado 2026-11-03: só a saudação do colaborador aparecia). Agora fica um
    // marcador, e a ordem da conversa se mantém.
    if (!mediaUrl && !text && media) {
      const label = { audio: 'áudio', image: 'imagem', video: 'vídeo', document: 'documento' }[media.type] || media.type;
      text = `[${label} não disponível]${media.fileName ? ' ' + media.fileName : ''}`;
    }

    if (!mediaUrl && !text) return null;

    return {
      phone,
      // Nome que o próprio contato definiu no WhatsApp dele — só vem em
      // mensagens recebidas (m.key.fromMe === false); usado pra já
      // preencher o nome do contato na interface sem cadastro manual.
      // Em grupo, NUNCA vem daqui (senão o nome da CONVERSA seria
      // sobrescrito pelo nome de quem mandou por último) — o nome do
      // grupo já vem de outro lugar (wa_groups.name, definido na criação),
      // e quem mandou fica em senderName, separado.
      // Grupo comum: o "pushName" da CONVERSA é o assunto (nome) do grupo — é o
      // que dá nome à conversa na lista (listConversations usa push_name). É
      // sempre o MESMO valor, então não oscila conforme quem falou por último.
      pushName: isPlainGroup ? await this._groupSubject(m.key.remoteJid) : isGroupMsg || m.key.fromMe ? null : m.pushName || null,
      // Preenchidos SÓ em mensagem de grupo de card — telefone/nome de
      // quem mandou DENTRO do grupo (não a conversa em si). DM nunca
      // preenche isso (remetente já é a conversa inteira, sem
      // ambiguidade) — ver comentário acima de onde phone é resolvido.
      senderPhone,
      senderName,
      // true pra mensagem que veio de messaging-history.set (backfill) —
      // usado por quem consome o evento 'message' pra decidir se dispara
      // notificação/broadcast/timeline (mensagem histórica não deveria,
      // ver src/server.js onMessage).
      isHistory,
      message: {
        id: m.key.id,
        type: mediaUrl ? media.type : contactText ? 'contact' : 'text',
        text,
        mediaUrl,
        mimetype: mediaUrl ? mimetype : null,
        direction: m.key.fromMe ? 'out' : 'in',
        status: m.key.fromMe ? 'sent' : 'delivered',
        createdAt: new Date((m.messageTimestamp || Date.now() / 1000) * 1000).toISOString(),
        replyToId: this._extractReplyToId(content),
        fileName: media?.fileName || null,
      },
    };
  }

  _extractText(message) {
    const text = message.conversation || message.extendedTextMessage?.text;
    if (text) return text;
    // Localização: vira texto com link do mapa (antes a mensagem sumia).
    const loc = message.locationMessage || message.liveLocationMessage;
    if (loc && loc.degreesLatitude != null && loc.degreesLongitude != null) {
      const where = [loc.name, loc.address].filter(Boolean).join(' — ');
      return `📍 Localização${where ? ': ' + where : ''}\nhttps://maps.google.com/?q=${loc.degreesLatitude},${loc.degreesLongitude}`;
    }
    return null;
  }

  // Cartão de contato (um ou vários) -> "Nome\n+5521999999999" por contato, ou null.
  // O telefone vem do vCard: o campo waid (número no WhatsApp) quando existe, senão
  // o número do TEL só com dígitos.
  _extractContactCard(message) {
    const cards = message.contactMessage
      ? [message.contactMessage]
      : message.contactsArrayMessage?.contacts || [];
    if (!cards.length) return null;
    const blocks = cards.slice(0, 10).map((c) => {
      const vcard = String(c.vcard || '');
      const name = c.displayName || (vcard.match(/^FN[^:]*:(.*)$/m) || [])[1]?.trim() || 'Contato';
      const phones = [];
      for (const line of vcard.split(/\r?\n/)) {
        if (!/^(item\d+\.)?TEL/i.test(line)) continue;
        const waid = (line.match(/waid=(\d+)/i) || [])[1];
        const digits = waid || line.slice(line.lastIndexOf(':') + 1).replace(/\D/g, '');
        if (digits && !phones.includes(digits)) phones.push(digits);
      }
      return [name, ...phones.map((p) => '+' + p)].join('\n');
    });
    return blocks.join('\n\n');
  }

  // Id da mensagem original quando esta é uma resposta ("reply") a outra —
  // o WhatsApp guarda isso em `contextInfo.stanzaId`, dentro do tipo real da
  // mensagem (nunca em `conversation`: uma resposta de texto sempre chega
  // como extendedTextMessage, mesmo sem nenhuma formatação especial).
  _extractReplyToId(message) {
    const ctx =
      message.extendedTextMessage?.contextInfo ||
      message.imageMessage?.contextInfo ||
      message.videoMessage?.contextInfo ||
      message.audioMessage?.contextInfo ||
      message.documentMessage?.contextInfo ||
      message.contactMessage?.contextInfo ||
      message.stickerMessage?.contextInfo;
    return ctx?.stanzaId || null;
  }

  // Mensagem de imagem, áudio, vídeo ou documento -> { type, mimetype, caption,
  // fileName?, fileLength } | null. Recebe o conteúdo já desembrulhado
  // (normalizeMessageContent), então documento com legenda cai em documentMessage.
  _extractMediaInfo(message) {
    const info = this._mediaInfoWithoutSize(message);
    if (!info) return null;
    // Tamanho declarado pelo WhatsApp (pode vir como Long do protobuf) — usado pra
    // não baixar arquivo acima do limite do Storage (MEDIA_MAX_BYTES).
    const raw = info.raw.fileLength;
    const fileLength = Number(raw?.toNumber?.() ?? raw ?? 0) || 0;
    const { raw: _raw, ...rest } = info;
    return { ...rest, fileLength };
  }

  _mediaInfoWithoutSize(message) {
    if (message.imageMessage) {
      return {
        type: 'image',
        mimetype: message.imageMessage.mimetype,
        caption: message.imageMessage.caption || null,
        raw: message.imageMessage,
      };
    }
    // Figurinha: imagem webp, que o navegador mostra como imagem.
    if (message.stickerMessage) {
      return { type: 'image', mimetype: message.stickerMessage.mimetype || 'image/webp', caption: null, raw: message.stickerMessage };
    }
    if (message.videoMessage || message.ptvMessage) {
      // ptvMessage = vídeo redondo (recado de vídeo).
      const v = message.videoMessage || message.ptvMessage;
      return { type: 'video', mimetype: v.mimetype || 'video/mp4', caption: v.caption || null, raw: v };
    }
    if (message.audioMessage) {
      return { type: 'audio', mimetype: message.audioMessage.mimetype, caption: null, raw: message.audioMessage };
    }
    if (message.documentMessage) {
      return {
        type: 'document',
        mimetype: message.documentMessage.mimetype || 'application/octet-stream',
        caption: message.documentMessage.caption || null,
        fileName: message.documentMessage.fileName || null,
        raw: message.documentMessage,
      };
    }
    return null;
  }
}

module.exports = { WhatsAppGateway };
