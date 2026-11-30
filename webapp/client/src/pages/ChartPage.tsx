import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import type { AppEvent, AssetInfo, Candle, ClassicStrategyId, Direction, Settings } from '@polarium12c/shared';
import { api, type AssetScanRanking, type WatchlistEntry } from '../api.js';
import {
  CandleChart,
  type ActiveOrderLine,
  type CandleChartHandle,
  type ChartMarker,
  type SRLevelLine,
} from '../components/CandleChart.js';
import {
  findBestStrategy,
  runActivePatternStrategy,
  runSingleClassicStrategy,
  type BestStrategyResult,
} from '../lib/bestStrategyFinder.js';
import { useLiveSocket } from '../hooks/useLiveSocket.js';

const SCAN_DAYS = 1; // periodo curto de proposito: a varredura roda em TODOS os ativos, 1 dia ja e pesado

// Pedido explicito do usuario, apos 2 entradas em que o aviso "ENTRADA AGORA" ficou ligado o
// minuto quase inteiro e desligou sozinho faltando ~2s pra fechar (o pior momento possivel pra
// mudar de ideia): o aviso so acende dentro dos ultimos N segundos da vela — nunca antes — e,
// uma vez aceso dentro dessa janela, fica TRAVADO ate a vela fechar (nenhuma rechecagem
// consegue apagar ele de novo). Antes da janela, o setup pode estar "pronto" nos bastidores
// (os marcadores de confirmacao no grafico continuam aparecendo normalmente), mas o aviso de
// entrada em si so e exibido se, numa checagem feita JA dentro da janela, o servidor confirmar
// que continua pronto — "nao provou, nao indica entrada".
const ENTRY_CONFIRM_WINDOW_SECONDS = 10;

/** Mesma forma do StrategyProgress do servidor (ver server/src/strategies/classicStrategies.ts)
 * — quanto do setup ja esta em pe pra um par ativo+estrategia vigiado. */
interface StrategyProgress {
  stage: number;
  totalStages: number;
  direction: Direction | null;
  readyNow: boolean;
}

/** Placar historico (do dia, mesmo periodo da ultima varredura) desse par ativo+estrategia —
 * "quantos WIN/LOSS essa estrategia ja teve hoje nesse ativo", pra contextualizar o sinal ao
 * vivo com o desempenho recente, nao so a taxa de acerto generica do ranking. */
interface WatchlistStats {
  wins: number;
  losses: number;
}

interface WatchlistItem {
  activeId: number;
  assetName: string;
  strategyId: ClassicStrategyId;
  strategyName: string;
  progress: StrategyProgress;
  /** vem do ranking da ultima varredura (ver updateWatchlistFromRanking) — undefined so se o
   * par chegou de algum jeito fora dessa varredura (nao deveria acontecer hoje). */
  stats?: WatchlistStats;
  /** epoch ms — so preenchido quando a entrada ESTAVA pronta (readyNow) e deixou de estar no
   * ultimo instante (a vela de confirmacao nao se sustentou). Mostra "Nao entre" por uns
   * segundos em vez de so sumir, ja que o usuario podia estar prestes a clicar. Progresso
   * parcial que se desfaz ANTES de ficar pronto nao usa isso — some direto, sem rastro. */
  cancelledAt?: number;
  /** epoch ms de quando este progresso (este payload exato) chegou do servidor — trava de
   * seguranca contra "falso positivo": se um item ficar marcado como pronto pra entrar por mais
   * tempo do que uma vela M1 deveria durar sem nenhuma atualizacao nova chegando, ele e tratado
   * como obsoleto e some da lista (ver sortedWatchlist) em vez de continuar piscando "Entrada em
   * Ns" indefinidamente — o contador em si e so relogio de parede, nao prova que o sinal ainda
   * vale. */
  receivedAt: number;
}

const WATCHLIST_CANCEL_GRACE_MS = 8000;
// Uma vela M1 dura 60s — da folga de mais uma vela inteira (mais a folga de indexacao do
// servidor) antes de considerar um aviso "pronto pra entrar" obsoleto sem atualizacao nova.
const WATCHLIST_READY_STALE_MS = 130_000;

/** 'auto' = deixa o app escolher a melhor entre todas; os demais sao escolha manual do usuario. */
type StrategyMode = 'auto' | 'pattern' | ClassicStrategyId;

function formatPct(p: number): string {
  return `${(p * 100).toFixed(1)}%`;
}

function formatPrice(p: number): string {
  return p.toFixed(5);
}

function formatMs(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatMoney(v: number): string {
  return v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** CALL se a vela (ainda formando ou ja fechada) esta verde ate agora, PUT se vermelha, null se doji. */
function liveCandleDirection(c: Candle): Direction | null {
  if (c.close > c.open) return 'CALL';
  if (c.close < c.open) return 'PUT';
  return null;
}

/** Entrada manual que acabou de ser enviada — acompanhada em tempo real no grafico ate resolver. */
interface ActiveOrder {
  signalId: string;
  direction: Direction;
  entryPrice: number;
  /** epoch seconds — quando a vela de entrada (M1) fecha e a ordem deve resolver. */
  expiresAt: number;
  amount: number;
  payoutPercentage: number | null;
  status: 'OPEN' | 'WIN' | 'LOSS' | 'DOJI';
  pnl?: number;
  /** epoch ms (Date.now(), nao epoch seconds como expiresAt) — quando o resultado chegou.
   * So controla quanto tempo a entrada ainda aparece na FAIXA de status (ver visibleBannerOrders);
   * a linha no grafico e o marcador WIN/LOSS continuam ate a proxima entrada, independente disso. */
  resolvedAt?: number;
}

async function resolveStrategy(assetId: number, days: number, mode: StrategyMode): Promise<BestStrategyResult | null> {
  if (mode === 'auto') return findBestStrategy(assetId, days);
  if (mode === 'pattern') return runActivePatternStrategy(assetId, days);
  return runSingleClassicStrategy(assetId, days, mode);
}

/**
 * Tela inicial do app: assim que carrega, varre TODOS os ativos (1 dia) e ja abre direto o
 * ativo+estrategia com melhor taxa de acerto — grafico de candlestick real em tempo real,
 * estilo corretora, com as entradas (win/loss) marcadas e um aviso visual, no grafico e numa
 * faixa, quando o setup acabou de se completar (a vela atual e a entrada). Pensada pra caber
 * numa unica tela: sem lista de ativos pra navegar (so o melhor importa aqui), e com os botoes
 * Comprar/Vender ao LADO do grafico em telas largas (celular deitado incluso), nao embaixo —
 * tudo visivel junto, sem precisar rolar. Os botoes sao so visuais: este app nunca envia ordem
 * nenhuma, so monitora e sugere — quem decide e executa e sempre o usuario.
 */
export function ChartPage() {
  const [assets, setAssets] = useState<AssetInfo[]>([]);
  const [selectedAssetId, setSelectedAssetId] = useState<number | null>(null);
  const [days, setDays] = useState(SCAN_DAYS);
  const [strategyMode, setStrategyMode] = useState<StrategyMode>('auto');
  const [candles, setCandles] = useState<Candle[]>([]);
  const [srLevels, setSrLevels] = useState<SRLevelLine[]>([]);
  const [loadingChart, setLoadingChart] = useState(false);
  const [chartError, setChartError] = useState<string | null>(null);
  const [watchingAssetId, setWatchingAssetId] = useState<number | null>(null);
  const [liveCandle, setLiveCandle] = useState<Candle | null>(null);
  const [best, setBest] = useState<BestStrategyResult | null | 'loading'>(null);
  const [pendingSignal, setPendingSignal] = useState<Direction | null>(null);
  // epoch seconds (candle.from) de cada vela que ja esta sendo contada no setup da estrategia
  // ABERTA no grafico agora (parcial OU pronto) — pra marcar EXATAMENTE essas velas, nao so
  // avisar com um numero (ver detectStrategyProgress no servidor).
  const [chartSetupCandleTimes, setChartSetupCandleTimes] = useState<number[]>([]);
  // totalStages da estrategia ABERTA no grafico agora — so pra legendar corretamente o marcador
  // da ultima vela contada (ver markers abaixo): sem isso, "(última)" aparecia em qualquer
  // confirmacao parcial, dando a entender que a estrategia ja tinha completado todas as etapas
  // quando na verdade so faltava, por exemplo, a 3a de 5 (Compressao->Breakout).
  const [chartProgressTotalStages, setChartProgressTotalStages] = useState<number | null>(null);
  // Direcao do progresso ABERTO no grafico agora (null = ainda nao decidida, ex.: Compressao
  // antes do rompimento) — junto com chartSetupCandleTimes/chartProgressTotalStages, da pra
  // espelhar o progresso do grafico na linha da vigilancia sem depender do que o servidor ainda
  // nao mandou (ver isActiveChartRow mais abaixo).
  const [chartProgressDirection, setChartProgressDirection] = useState<Direction | null>(null);
  const [scanStatus, setScanStatus] = useState<'idle' | 'scanning' | 'done' | 'error'>('idle');
  const [scanInfo, setScanInfo] = useState<{ assetsScanned: number; tookMs: number; bestAssetName?: string } | null>(null);
  const [scanRanking, setScanRanking] = useState<AssetScanRanking[]>([]);
  const [showRanking, setShowRanking] = useState(false);
  const [resultIndex, setResultIndex] = useState<number | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  // Estados novos so da interface (mockup "Painel"): nenhum muda o que e calculado/enviado, so
  // o que fica visivel na tela.
  const [showAssetPicker, setShowAssetPicker] = useState(false); // chevron do cabecalho do grafico
  const [editingLimits, setEditingLimits] = useState(false); // card Valor/Stop loss/Meta
  const [watchlistCardOpen, setWatchlistCardOpen] = useState(true); // card "Estratégias se formando ao vivo"
  const [watchlistShowAll, setWatchlistShowAll] = useState(false); // dentro do card: top 2 vs lista inteira
  // Entrada com atraso de 2s armada (ver placeOrder) — null = nenhuma esperando pra disparar.
  const [scheduledOrder, setScheduledOrder] = useState<{ direction: Direction; fireAtSec: number } | null>(null);
  const scheduledOrderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [orderStatus, setOrderStatus] = useState<'idle' | 'placing' | 'placed' | 'blocked' | 'error'>('idle');
  const [orderMessage, setOrderMessage] = useState<string | null>(null);
  // 2+ entradas simultaneas no mesmo ativo sao permitidas (cliques repetidos em Comprar/Vender
  // acumulam, nao substituem) — por isso e uma LISTA, nao uma entrada so.
  const [activeOrders, setActiveOrders] = useState<ActiveOrder[]>([]);
  const [resultToast, setResultToast] = useState<{ status: 'WIN' | 'LOSS' | 'DOJI'; pnl?: number } | null>(null);
  const [now, setNow] = useState(() => new Date());
  // Chave composta `activeId:strategyId` — agora vigiamos TODOS os ativos x TODAS as
  // estrategias, entao o mesmo ativo pode ter mais de um aviso ativo ao mesmo tempo (uma
  // estrategia diferente cada), nao so um por ativo como antes (so top 3).
  const [watchlistProgress, setWatchlistProgress] = useState<Record<string, WatchlistItem>>({});
  // Placar wins/losses do dia por par ativo+estrategia, da ULTIMA varredura (ver
  // updateWatchlistFromRanking) — ref (nao state) porque so e LIDO dentro do handler de
  // WATCHLIST_SIGNAL (que roda a cada evento, nao precisa re-renderizar so por isso mudar).
  const watchlistStatsRef = useRef<Record<string, WatchlistStats>>({});
  const { events, lastCandleUpdate } = useLiveSocket();
  const { refreshHeader } = useOutletContext<{ events: AppEvent[]; settings: Settings | null; refreshHeader: () => Promise<void> }>();
  const watchingAssetIdRef = useRef<number | null>(null);
  watchingAssetIdRef.current = watchingAssetId;
  const bestRef = useRef<BestStrategyResult | null | 'loading'>(null);
  bestRef.current = best;
  const daysRef = useRef(days);
  daysRef.current = days;
  const strategyModeRef = useRef(strategyMode);
  strategyModeRef.current = strategyMode;
  const scanStartedRef = useRef(false);
  const chartRef = useRef<CandleChartHandle>(null);
  // Ultimo pendingSignal exibido — usado so pra decidir se uma rechecagem pode DESLIGAR o aviso
  // "ENTRADA AGORA" (ver TRAVA DOS ULTIMOS 20s em checkPendingSignal abaixo).
  const pendingSignalRef = useRef<Direction | null>(null);
  pendingSignalRef.current = pendingSignal;
  // Timer do recalculo com folga de 2s apos um fechamento de vela (ver efeito de CANDLE_CLOSED
  // abaixo) — fica numa ref, NAO num `return () => clearTimeout(...)` do proprio efeito, porque
  // esse efeito reroda a cada evento (inclusive tick de preco ao vivo), o que cancelava o timer
  // antes dele disparar.
  const candleCloseRecheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // So da pra checar progresso pra estrategias classicas (o padrao customizado tem seu proprio
  // aviso ao vivo via LiveMonitorService, quando esta entre os ativos monitorados). Busca o
  // progresso INTEIRO (nao so "pronto ou nao") pra poder marcar no grafico quais velas estao
  // sendo contadas na analise agora, parcial ou pronta.
  const checkPendingSignal = useCallback(async (bestOverride?: BestStrategyResult | null, assetIdOverride?: number, daysOverride?: number) => {
    const b = bestOverride !== undefined ? bestOverride : bestRef.current;
    const assetId = assetIdOverride ?? watchingAssetIdRef.current;
    // IMPORTANTE: usa o `days` passado explicitamente (ex.: SCAN_DAYS quando vem de um clique na
    // lista de vigilancia), nunca so `daysRef.current` — antes, um clique na lista podia carregar
    // o grafico com N dias de velas mas consultar o progresso com um `days` DIFERENTE (o que
    // estivesse selecionado no filtro "Dias" da tela, que nao e resetado por esse clique),
    // fazendo o calculo de medias/lookback da estrategia bater com uma janela de velas diferente
    // da exibida — podendo resultar em "nenhuma indicacao" mesmo com a lista mostrando progresso.
    const d = daysOverride ?? daysRef.current;
    if (!b || b === 'loading' || b.kind !== 'classic' || !b.strategyId || assetId === null) {
      setPendingSignal(null);
      setChartSetupCandleTimes([]);
      setChartProgressTotalStages(null);
      setChartProgressDirection(null);
      return;
    }
    try {
      const { progress } = await api.getStrategyProgress(assetId, d, b.strategyId);
      // Os marcadores de confirmacao (quais velas estao contando) continuam refletindo o
      // progresso de verdade o tempo todo, mesmo fora da janela de confirmacao final abaixo —
      // so o AVISO de entrada em si (pendingSignal, banner "ENTRADA AGORA" + botoes pulsando)
      // segue a regra especial. IMPORTANTE: sempre SUBSTITUI (nunca "Math.max" com o valor
      // anterior) — uma quebra de padrao pode fazer o stage CAIR (ex.: 4a de 5 pra 1a de 5, um
      // setup novo comecando do zero), e precisa refletir isso, nao so crescer.
      setChartSetupCandleTimes(progress?.setupCandleTimes ?? []);
      setChartProgressTotalStages(progress?.totalStages ?? null);
      setChartProgressDirection(progress?.direction ?? null);

      const secondsToClose = 60 - new Date().getSeconds();
      const insideConfirmWindow = secondsToClose <= ENTRY_CONFIRM_WINDOW_SECONDS;
      let nextPendingSignal: Direction | null;
      if (pendingSignalRef.current !== null && insideConfirmWindow) {
        // Ja confirmado e ainda dentro da janela final: fica TRAVADO — ignora qualquer
        // rechecagem que tentaria apagar o aviso (ver ENTRY_CONFIRM_WINDOW_SECONDS acima).
        nextPendingSignal = pendingSignalRef.current;
      } else {
        // Fora da janela (cedo demais, ou a vela ja fechou e isso aqui e uma checagem atrasada
        // da vela anterior) OU ainda nao tinha confirmado antes: so acende se o servidor disser
        // "pronto" NESTA checagem E estivermos dentro da janela final. "Pronto" fora da janela
        // nunca acende o aviso sozinho — so os marcadores acima refletem isso.
        nextPendingSignal = progress?.readyNow && insideConfirmWindow ? progress.direction : null;
      }
      setPendingSignal(nextPendingSignal);
    } catch {
      // falha ao checar nao deve derrubar a tela — so nao mostra aviso dessa vez
    }
  }, []);

  const loadChartFor = useCallback(async (assetId: number, modeOverride?: StrategyMode, daysOverride?: number) => {
    const mode = modeOverride ?? strategyModeRef.current;
    const d = daysOverride ?? daysRef.current;
    setSelectedAssetId(assetId);
    setChartError(null);
    setLoadingChart(true);
    setBest('loading');
    setLiveCandle(null);
    setPendingSignal(null);
    setChartSetupCandleTimes([]);
    setChartProgressTotalStages(null);
    setChartProgressDirection(null);
    setActiveOrders([]);
    setSrLevels([]);
    try {
      const [data] = await Promise.all([api.getCandles(assetId, d), api.watchChartAsset(assetId)]);
      setCandles(data);
      setWatchingAssetId(assetId);
    } catch (err) {
      setChartError(err instanceof Error ? err.message : String(err));
      setCandles([]);
      setWatchingAssetId(null);
    } finally {
      setLoadingChart(false);
    }

    // Niveis de Suporte/Resistencia pra desenhar no grafico — so visual (nao decide sinal),
    // entao uma falha aqui nao deve atrapalhar o resto da tela.
    api
      .getSupportResistanceLevels(assetId, d)
      .then((levels) => {
        setSrLevels([
          ...levels.support.map((l) => ({ ...l, type: 'support' as const })),
          ...levels.resistance.map((l) => ({ ...l, type: 'resistance' as const })),
        ]);
      })
      .catch(() => {});

    try {
      const result = await resolveStrategy(assetId, d, mode);
      setBest(result);
      checkPendingSignal(result, assetId, d);
    } catch (err) {
      setBest(null);
      setChartError((prev) => prev ?? (err instanceof Error ? err.message : String(err)));
    }
  }, [checkPendingSignal]);

  // Vigia em segundo plano os pares ativo+estrategia do RANKING (ate 20, do 1o ao 20o colocado)
  // — avisa via WebSocket quando "esse mesmo cenario" (o que colocou aquele ativo no ranking)
  // comeca a se formar de novo, mesmo com o usuario olhando outro ativo no grafico. Dedup por
  // ativo+estrategia (o ranking ja vem sem repetir).
  function updateWatchlistFromRanking(top: AssetScanRanking[]) {
    const slice = top.slice(0, 20);
    const entries: WatchlistEntry[] = slice.map((row) => ({
      activeId: row.activeId,
      assetName: row.assetName,
      strategyId: row.strategyId,
      strategyName: row.strategyName,
    }));
    // Guarda o placar wins/losses de hoje de cada par — usado pra anotar cada linha da lista ao
    // vivo com "quantos WIN/LOSS essa estrategia ja teve hoje nesse ativo" (ver WATCHLIST_SIGNAL).
    const stats: Record<string, WatchlistStats> = {};
    for (const row of slice) {
      stats[`${row.activeId}:${row.strategyId}`] = { wins: row.wins, losses: row.losses };
    }
    watchlistStatsRef.current = stats;
    setWatchlistProgress({});
    api.setWatchlist(entries).catch(() => {});
  }

  // Varredura completa: roda as 10 estrategias classicas em TODOS os ativos (periodo curto,
  // 1 dia) e abre direto o par ativo+estrategia que teve a melhor taxa de acerto.
  const runFullScan = useCallback(async () => {
    setScanStatus('scanning');
    try {
      const res = await api.scanAllAssets(SCAN_DAYS);
      setScanInfo({ assetsScanned: res.assetsScanned, tookMs: res.tookMs, bestAssetName: res.best?.assetName });
      setScanRanking(res.top);
      updateWatchlistFromRanking(res.top);
      setScanStatus('done');
      if (res.best) {
        setDays(SCAN_DAYS);
        setStrategyMode(res.best.strategyId);
        loadChartFor(res.best.activeId, res.best.strategyId, SCAN_DAYS);
      }
    } catch {
      setScanStatus('error');
    }
  }, [loadChartFor]);

  useEffect(() => {
    api.getAssets().then(setAssets).catch(() => {});
    api.getSettings().then(setSettings).catch(() => {});
  }, []);

  // Relogio ao vivo — pra entrar manualmente SEM delay/gap, o usuario precisa ver a hora
  // exata, nao so "confiar" no grafico (que pode ter alguns ms de atraso de rede ate chegar).
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  // Checagem final de confirmacao: dentro dos ultimos ENTRY_CONFIRM_WINDOW_SECONDS segundos da
  // vela, reconsulta o progresso a CADA segundo (em vez de esperar o proximo CANDLE_CLOSED ou a
  // rede de seguranca de 15s, que podem nao cair exatamente dentro da janela) — e exatamente
  // essa checagem, feita JA dentro da janela, que decide se o aviso "ENTRADA AGORA" acende (ver
  // checkPendingSignal). Sem rodar aqui, o aviso podia nunca chegar a confirmar dentro da janela
  // (se a ultima checagem antes dela tivesse sido feita cedo demais no minuto).
  useEffect(() => {
    const secondsToClose = 60 - now.getSeconds();
    if (watchingAssetIdRef.current !== null && secondsToClose <= ENTRY_CONFIRM_WINDOW_SECONDS) {
      checkPendingSignal();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now]);

  // Rede de seguranca independente do WebSocket: o recalculo normal dos marcadores do grafico
  // (markers de confirmacao, "ENTRADA AGORA") depende de ver um evento CANDLE_CLOSED do ativo
  // certo chegar como o MAIS RECENTE em `events` (ver efeito abaixo) — se esse evento especifico
  // se perder (reconexao do WS, ou uma rajada de eventos de OUTROS ativos vigiados chegando
  // logo depois dele, empurrando-o pra fora da posicao [0] antes do React re-renderizar), o
  // grafico aberto fica "preso" num estagio antigo indefinidamente, so se corrigindo no PROXIMO
  // fechamento de vela que tiver sorte de chegar isolado. Esse intervalo reconsulta o progresso
  // periodicamente (mesmo endpoint, mesmos parametros) como reforco — se nada mudou, e so uma
  // chamada extra; se algo tinha ficado pra tras, se autocorrige em no maximo 15s.
  useEffect(() => {
    const id = setInterval(() => {
      if (watchingAssetIdRef.current !== null) checkPendingSignal();
    }, 15000);
    return () => clearInterval(id);
  }, [checkPendingSignal]);

  // Analise inicial automatica — so uma vez, assim que a lista de ativos chega.
  useEffect(() => {
    if (assets.length === 0 || scanStartedRef.current) return;
    scanStartedRef.current = true;
    runFullScan();
  }, [assets, runFullScan]);

  // Para a transmissao ao sair da tela (sem isso, o servidor continuaria assinado no ultimo
  // ativo escolhido indefinidamente). A watchlist (todos os ativos) e vigilancia do servidor,
  // independente da tela aberta — continua rodando em segundo plano.
  useEffect(() => {
    return () => {
      if (watchingAssetIdRef.current !== null) api.unwatchChartAsset().catch(() => {});
    };
  }, []);

  // Progresso das estrategias do ranking (ate 20 pares ativo+estrategia, vigiados em segundo
  // plano no servidor desde a ultima verificacao) — chega mesmo que o usuario esteja olhando
  // outro ativo no grafico agora. O servidor manda um snapshot inicial assim que a watchlist e
  // definida e dali em diante so quando o progresso de um par MUDA (nunca fica reportando o
  // mesmo estagio a cada fechamento de vela pra nao inundar a tela).
  useEffect(() => {
    const last = events[0];
    if (!last || last.type !== 'WATCHLIST_SIGNAL' || last.activeId === undefined) return;
    const payload = last.payload as unknown as WatchlistEntry & { progress: StrategyProgress | null };
    const key = `${payload.activeId}:${payload.strategyId}`;
    setWatchlistProgress((prev) => {
      const next = { ...prev };
      const prevItem = prev[key];
      // So considera "estava pronta" se realmente estava — nao conta um aviso de cancelamento
      // ja em exibicao como "pronta" de novo.
      const wasReady = prevItem !== undefined && prevItem.progress.readyNow && prevItem.cancelledAt === undefined;
      const base = {
        activeId: payload.activeId,
        assetName: payload.assetName,
        strategyId: payload.strategyId,
        strategyName: payload.strategyName,
        stats: watchlistStatsRef.current[key],
      };

      if (payload.progress) {
        const stillReady = payload.progress.readyNow;
        next[key] =
          wasReady && !stillReady
            ? { ...base, progress: payload.progress, cancelledAt: Date.now(), receivedAt: Date.now() } // estava pronta, caiu pra parcial de novo — avisa
            : { ...base, progress: payload.progress, receivedAt: Date.now() };
      } else if (wasReady) {
        // Estava pronta pra entrar e a vela de confirmacao NAO se sustentou — avisa "Nao entre"
        // por um tempo em vez de so sumir (o usuario podia estar prestes a clicar).
        next[key] = { ...base, progress: prevItem!.progress, cancelledAt: Date.now(), receivedAt: Date.now() };
      } else {
        // Progresso parcial que nunca chegou a ficar pronto, e se desfez — some sem deixar rastro.
        delete next[key];
      }
      return next;
    });
  }, [events]);

  // Vela recem-fechada do ativo sendo transmitido — vira a "ponta ao vivo" do grafico, sem
  // nunca reconstruir o array historico inteiro (ver CandleChart: so a ultima barra muda). Toda
  // vez que uma vela fecha tambem e o momento certo de reavaliar se o setup da estrategia
  // acabou de se completar (a vela que vai comecar agora seria a entrada).
  useEffect(() => {
    const last = events[0];
    if (!last || last.type !== 'CANDLE_CLOSED' || last.activeId !== watchingAssetIdRef.current) return;
    const candle = (last.payload as { candle?: Candle }).candle;
    if (candle) setLiveCandle(candle);

    // A vela que acabou de fechar pode ter sido a entrada de uma ocorrencia da estrategia —
    // sem recalcular aqui, o placar W/L e os marcadores do grafico ficam "congelados" no
    // snapshot de quando a tela abriu, mesmo com novos WIN/LOSS acontecendo ao vivo. A mesma
    // folga de 2s usada na vigilancia em segundo plano (WatchlistWatcher) e aplicada aqui —
    // sem ela, o proprio grafico aberto podia, por um instante, "esquecer" a confirmacao que
    // acabou de fechar (corretora ainda indexando a vela no historico) e so recuperar o
    // marcador dela no PROXIMO fechamento.
    //
    // BUG CORRIGIDO: o timer NAO pode ser limpo via `return () => clearTimeout(timer)` deste
    // efeito, porque este efeito reroda a cada evento novo em `events` — inclusive CANDLE_UPDATED
    // (tick de preco ao vivo, que chega varias vezes por segundo). Cada um desses ticks fazia o
    // React rodar a limpeza do efeito ANTERIOR antes de rodar este, cancelando o timer de 2s que
    // tinha acabado de ser armado — na pratica, como sempre chega um tick antes dos 2s passarem,
    // o recalculo apos um fechamento de vela NUNCA rodava de verdade, e os marcadores do grafico
    // ficavam presos no ultimo calculo que conseguiu completar (por isso a lista de vigilancia,
    // que usa um timer independente no servidor, avancava e o grafico aberto nao). O timer agora
    // mora numa ref que so e limpa explicitamente (fechamento novo de verdade, ou desmontagem),
    // nunca pelo ciclo de vida automatico do efeito.
    const assetId = watchingAssetIdRef.current;
    if (assetId === null) return;
    if (candleCloseRecheckTimerRef.current !== null) clearTimeout(candleCloseRecheckTimerRef.current);
    candleCloseRecheckTimerRef.current = setTimeout(() => {
      candleCloseRecheckTimerRef.current = null;
      resolveStrategy(assetId, daysRef.current, strategyModeRef.current)
        .then((result) => {
          setBest(result);
          checkPendingSignal(result, assetId, daysRef.current);
        })
        .catch(() => {
          // falha ao recalcular nao deve derrubar a tela — mantem o placar anterior
        });
    }, 2000);
  }, [events, checkPendingSignal]);

  // Desmontagem da tela: cancela qualquer recalculo ainda pendente (ver efeito acima) pra nao
  // chamar setState depois que o componente ja saiu.
  useEffect(() => {
    return () => {
      if (candleCloseRecheckTimerRef.current !== null) clearTimeout(candleCloseRecheckTimerRef.current);
      if (scheduledOrderTimerRef.current !== null) clearTimeout(scheduledOrderTimerRef.current);
    };
  }, []);

  // Resultado de QUALQUER entrada manual em acompanhamento: WIN/LOSS/DOJI chegam via evento
  // (emitidos pelo OrderService quando pollForResolution confirma o fechamento na corretora),
  // casados pelo signalId — pode haver 2+ entradas abertas, cada uma resolve independente.
  useEffect(() => {
    const last = events[0];
    if (!last) return;
    if (last.type !== 'WIN' && last.type !== 'LOSS' && last.type !== 'DOJI') return;
    const payload = last.payload as { signalId?: string; pnl?: number };
    const matched = activeOrders.find((o) => o.signalId === payload.signalId && o.status === 'OPEN');
    if (!matched) return;
    const status = last.type as 'WIN' | 'LOSS' | 'DOJI';
    setActiveOrders((prev) =>
      prev.map((o) => (o.signalId === payload.signalId ? { ...o, status, pnl: payload.pnl, resolvedAt: Date.now() } : o))
    );
    // Aviso igual ao do site oficial: o resultado chega so quando a corretora confirma (poll
    // em segundo plano), entao sem isso o usuario so saberia pelo proprio app da Polarium.
    setResultToast({ status, pnl: payload.pnl });
  }, [events, activeOrders]);

  // Fecha o aviso de resultado sozinho depois de um tempo — nao fica preso na tela.
  useEffect(() => {
    if (!resultToast) return;
    const id = setTimeout(() => setResultToast(null), 6000);
    return () => clearTimeout(id);
  }, [resultToast]);

  // Tick da vela AINDA EM FORMACAO (CANDLE_UPDATED) — e o que faz o grafico "se mexer" em
  // tempo real dentro do minuto, nao so quando uma vela fecha.
  useEffect(() => {
    if (!lastCandleUpdate || lastCandleUpdate.activeId !== watchingAssetIdRef.current) return;
    setLiveCandle(lastCandleUpdate.candle);
  }, [lastCandleUpdate]);

  const isLive = lastCandleUpdate !== null && lastCandleUpdate.activeId === watchingAssetId;

  function nameOf(id: number | null): string {
    if (id === null) return '';
    return assets.find((a) => a.id === id)?.name ?? `Ativo ${id}`;
  }

  function applyRanking(row: AssetScanRanking) {
    setDays(SCAN_DAYS);
    setStrategyMode(row.strategyId);
    loadChartFor(row.activeId, row.strategyId, SCAN_DAYS);
  }

  async function updateSettingsQuick(patch: Partial<Settings>) {
    if (!settings) return;
    const prev = settings;
    setSettings({ ...settings, ...patch }); // feedback imediato, otimista
    try {
      const next = await api.saveSettings(patch);
      setSettings(next);
      refreshHeader(); // o cabecalho (saldo/modo) tem seu PROPRIO settings — sem isso ficaria desatualizado ate um F5
    } catch (err) {
      setSettings(prev); // desfaz se o servidor recusar
      setOrderMessage(err instanceof Error ? err.message : String(err));
      setOrderStatus('error');
    }
  }

  function changeGale(level: 0 | 1 | 2) {
    updateSettingsQuick({ galeEnabled: level > 0, galeMaxLevels: level });
  }

  // Envio MANUAL de ordem — clique em Comprar/Vender. SEM confirmacao aqui, nem em REAL: a
  // confirmacao de "dinheiro de verdade" ja acontece uma unica vez, no momento de TROCAR pra
  // REAL (ver Layout/Header) — depois disso, cada clique precisa sair na hora, sem dialogo, sem
  // delay, pra entrar exatamente no segundo certo. Em OBSERVATION, nem tenta (o SafetyGate do
  // servidor bloquearia de qualquer forma, mas aqui evitamos a chamada e explicamos o motivo).
  async function executeOrderNow(direction: Direction) {
    if (watchingAssetId === null || !settings) return;
    if (settings.mode === 'OBSERVATION') {
      setOrderStatus('blocked');
      setOrderMessage('Modo OBSERVATION nunca envia ordem — troque pra DEMO ou REAL.');
      return;
    }
    setOrderStatus('placing');
    setOrderMessage(null);
    // Preco "agora", capturado ANTES do await — e o preco real do clique, nao de quando a
    // resposta do servidor chegar. Expiracao SEMPRE calculada do relogio (proximo fechamento
    // de minuto, M1), nunca de `liveCandle.to` — que pode estar parado na ultima vela que JA
    // fechou (ex.: clique logo apos um CANDLE_CLOSED, antes do proximo tick CANDLE_UPDATED
    // chegar), fazendo a contagem regressiva nascer zerada em vez de contar os ~60s reais.
    const entryPrice = liveCandle?.close ?? candles[candles.length - 1]?.close ?? null;
    const nowSec = Math.floor(Date.now() / 1000);
    const expiresAt = (Math.floor(nowSec / 60) + 1) * 60;
    try {
      const outcome = await api.placeManualOrder(watchingAssetId, direction);
      if (outcome.allowed) {
        setOrderStatus('placed');
        setOrderMessage(`Ordem enviada (${direction === 'CALL' ? 'compra' : 'venda'}).`);
        if (entryPrice !== null) {
          // Acumula — nao substitui — pra permitir 2+ entradas simultaneas no mesmo ativo
          // (cliques repetidos em Comprar/Vender), cada uma com seu proprio acompanhamento.
          setActiveOrders((prev) => [
            ...prev,
            {
              signalId: outcome.signalId,
              direction,
              entryPrice,
              expiresAt,
              amount: outcome.amount,
              payoutPercentage: outcome.payoutPercentage,
              status: 'OPEN',
            },
          ]);
        }
      } else {
        setOrderStatus('blocked');
        setOrderMessage(`Bloqueada: ${outcome.blockedBy.join(', ')}`);
      }
    } catch (err) {
      setOrderStatus('error');
      setOrderMessage(err instanceof Error ? err.message : String(err));
    }
  }

  // Entrada com atraso de 2s (pedido explicito, liga/desliga em Settings.delayedEntryEnabled):
  // em vez de enviar a ordem no instante do clique, espera ate faltarem EXATAMENTE 2s pro minuto
  // fechar (2s antes da proxima vela comecar) e SO ENTAO chama executeOrderNow — que calcula
  // preco/expiracao na hora que roda de verdade, entao ja sai certo mesmo disparando depois.
  // So 1 ordem agendada por vez (um novo clique antes do disparo cancela e reagenda a nova).
  function placeOrder(direction: Direction) {
    // Sem atraso ligado, ou sem como operar agora (sem ativo escolhido, ou settings ainda nao
    // carregou) — chama direto, sem agendar nada: executeOrderNow ja sabe mostrar o motivo do
    // bloqueio (ex.: "escolha um ativo", OBSERVATION nunca envia). Agendar aqui so pra falhar
    // 2s depois, silenciosamente, seria pior.
    if (!settings?.delayedEntryEnabled || watchingAssetId === null) {
      executeOrderNow(direction);
      return;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const secondsToClose = 60 - (nowSec % 60);
    const fireInSeconds = secondsToClose - 2;
    if (fireInSeconds <= 0) {
      // Ja estamos a 2s ou menos do fechamento (ou passou) — nao da mais pra esperar, dispara na hora.
      executeOrderNow(direction);
      return;
    }
    if (scheduledOrderTimerRef.current !== null) clearTimeout(scheduledOrderTimerRef.current);
    setScheduledOrder({ direction, fireAtSec: nowSec + fireInSeconds });
    scheduledOrderTimerRef.current = setTimeout(() => {
      scheduledOrderTimerRef.current = null;
      setScheduledOrder(null);
      executeOrderNow(direction);
    }, fireInSeconds * 1000);
  }

  function cancelScheduledOrder() {
    if (scheduledOrderTimerRef.current !== null) clearTimeout(scheduledOrderTimerRef.current);
    scheduledOrderTimerRef.current = null;
    setScheduledOrder(null);
  }

  const markers: ChartMarker[] = best && best !== 'loading' ? [...best.markers] : [];
  // Indicador visual NO PROPRIO GRAFICO de que o setup acabou de se formar — alem da faixa de
  // aviso e dos botoes pulsando, marca a propria vela que esta se formando agora.
  if (pendingSignal && liveCandle) {
    markers.push({
      time: liveCandle.from,
      position: pendingSignal === 'CALL' ? 'belowBar' : 'aboveBar',
      color: '#fbbf24',
      shape: 'circle',
      text: 'ENTRADA',
    });
  }
  // Marca EXATAMENTE quais velas ja fechadas estao sendo contadas na analise da estrategia
  // aberta agora (parcial ou pronta) — numeradas na ordem (1a, 2a...), pra responder "quais
  // velas estao sendo contadas nessa analise". A ULTIMA contada ganha destaque proprio (ambar,
  // nao azul). IMPORTANTE: so chamamos ela de "(última)" quando o setup esta de fato PRONTO
  // (pendingSignal != null, banner "ENTRADA AGORA" ativo) — rotular assim numa confirmacao
  // PARCIAL (ex.: 3a de 5 do Compressao->Breakout) dava a entender, errado, que a estrategia ja
  // tinha completado todas as etapas. Enquanto parcial, mostra "de N" (igual a lista de
  // vigilancia, ex. "3ª de 5") e chama a mais recente de "(mais recente)", nao "(última)".
  const isSetupComplete = pendingSignal !== null;
  const totalStagesLabel = chartProgressTotalStages ?? chartSetupCandleTimes.length;
  chartSetupCandleTimes.forEach((time, idx) => {
    const isLast = idx === chartSetupCandleTimes.length - 1;
    const stageNum = idx + 1;
    const text = isSetupComplete
      ? isLast
        ? `${stageNum}ª (última)`
        : `${stageNum}ª`
      : isLast
        ? `${stageNum}ª de ${totalStagesLabel} (mais recente)`
        : `${stageNum}ª de ${totalStagesLabel}`;
    markers.push({
      time,
      position: 'belowBar',
      color: isLast ? '#f59e0b' : '#38bdf8',
      shape: 'circle',
      text,
    });
  });
  // Cada entrada manual resolvida marca a sua PROPRIA vela de entrada (M1 = 60s antes da
  // expiracao) com o resultado e o valor — 2+ entradas simultaneas geram 2+ marcadores.
  for (const order of activeOrders) {
    if (order.status === 'OPEN') continue;
    const entryCandleFrom = order.expiresAt - 60;
    const pnlText = order.pnl !== undefined ? ` ${order.pnl >= 0 ? '+' : ''}${formatMoney(order.pnl)}` : '';
    markers.push({
      time: entryCandleFrom,
      position: order.direction === 'CALL' ? 'belowBar' : 'aboveBar',
      color: order.status === 'WIN' ? '#22c55e' : order.status === 'LOSS' ? '#f43f5e' : '#94a3b8',
      shape: order.status === 'WIN' ? 'arrowUp' : order.status === 'LOSS' ? 'arrowDown' : 'circle',
      text: `${order.status}${pnlText}`,
    });
  }
  // A biblioteca do grafico (lightweight-charts) exige os marcadores em ordem CRESCENTE de
  // tempo — aqui eles sao empilhados fora dessa ordem (o de "ENTRADA AGORA" usa o tempo da vela
  // AO VIVO, mais recente que as velas de confirmacao ja fechadas empilhadas depois dele; as
  // marcacoes de ordens tambem entram no fim, com tempos arbitrarios). Sem ordenar aqui, uma
  // lista fora de ordem podia fazer a biblioteca rejeitar o conjunto INTEIRO de marcadores
  // silenciosamente — nao so o que estava fora de ordem — deixando o grafico sem NENHUM
  // indicativo mesmo com dados corretos chegando do servidor.
  markers.sort((a, b) => a.time - b.time);
  const currentPrice = liveCandle?.close ?? candles[candles.length - 1]?.close ?? null;

  // Uma linha por entrada, pro grafico desenhar todas simultaneamente.
  const activeOrderLines: ActiveOrderLine[] = activeOrders.map((o) => ({
    id: o.signalId,
    entryPrice: o.entryPrice,
    result: o.status === 'OPEN' ? null : o.status,
  }));

  // A FAIXA de status so mostra entradas em andamento — uma vez resolvida, fica mais uns
  // segundos exibindo o resultado (pra dar tempo de ler) e depois SOME da lista sozinha,
  // mesmo com outras entradas ainda abertas ao lado. A linha no grafico e o marcador WIN/LOSS
  // nao dependem disso — continuam vindo de `activeOrders` inteiro, ate a proxima entrada.
  const BANNER_GRACE_MS = 8000;
  const visibleBannerOrders = activeOrders.filter(
    (o) => o.status === 'OPEN' || (o.resolvedAt !== undefined && now.getTime() - o.resolvedAt < BANNER_GRACE_MS)
  );

  // Totais agregados — "quanto tenho em jogo", "quanto ganho se tudo der WIN", "quanto ja
  // realizei" — somando as entradas ainda visiveis na faixa, nao todo o historico da sessao.
  const openOrders = visibleBannerOrders.filter((o) => o.status === 'OPEN');
  const totalOpenAmount = openOrders.reduce((sum, o) => sum + o.amount, 0);
  const totalEstimatedGain = openOrders.reduce(
    (sum, o) => sum + (o.payoutPercentage !== null ? o.amount * o.payoutPercentage : 0),
    0
  );
  const totalRealizedPnl = visibleBannerOrders
    .filter((o) => o.status !== 'OPEN' && o.pnl !== undefined)
    .reduce((sum, o) => sum + (o.pnl ?? 0), 0);

  // Quantos segundos faltam pro minuto atual fechar — a entrada de uma estrategia "pronta"
  // (readyNow) precisa acontecer ANTES disso, ja que e a vela que esta se formando AGORA que
  // serve de entrada. Mesma conta usada pelo acompanhamento de ordem aberta mais abaixo.
  const secondsToMinuteClose = 60 - (Math.floor(now.getTime() / 1000) % 60);

  // Lista de progresso ordenada: prontas pra entrar primeiro, depois por o quao perto estao
  // (stage/totalStages) — exatamente a ordem que ajuda a decidir "em qual eu entro agora".
  // Avisos de cancelamento ("Nao entre") somem sozinhos depois de um tempo de exibicao.
  const sortedWatchlist = Object.entries(watchlistProgress)
    .filter(([, item]) => item.cancelledAt === undefined || now.getTime() - item.cancelledAt < WATCHLIST_CANCEL_GRACE_MS)
    // Trava contra falso positivo: um aviso "pronta pra entrar" sem NENHUMA atualizacao nova ha
    // mais tempo do que uma vela M1 deveria durar e tratado como obsoleto e escondido, mesmo que
    // nenhum evento de cancelamento tenha chegado do servidor pra limpa-lo — o contador exibido
    // ao lado e so relogio de parede, entao sozinho ele NAO prova que o sinal ainda vale.
    .filter(([, item]) => !item.progress.readyNow || now.getTime() - item.receivedAt < WATCHLIST_READY_STALE_MS)
    .sort(([, a], [, b]) => {
      if (a.progress.readyNow !== b.progress.readyNow) return a.progress.readyNow ? -1 : 1;
      return b.progress.stage / b.progress.totalStages - a.progress.stage / a.progress.totalStages;
    });

  const isCancelledRow = (item: WatchlistItem) => item.cancelledAt !== undefined;

  /** Uma linha da lista de oportunidades do ranking — usada tanto no seletor de ativo (chevron
   * do cabecalho do grafico) quanto, se precisar de novo no futuro, em qualquer outro lugar que
   * precise desse mesmo resumo visual. Extraida pra nao duplicar essa logica toda. */
  function renderWatchlistRow(key: string, item: WatchlistItem) {
    const isCancelled = isCancelledRow(item);
    const isActiveChartRow = item.activeId === watchingAssetId && item.strategyId === strategyMode;
    const liveDir = isActiveChartRow && liveCandle ? liveCandleDirection(liveCandle) : null;
    const chartIsFresher = isActiveChartRow && chartProgressTotalStages === item.progress.totalStages;
    const effectiveStage = chartIsFresher ? chartSetupCandleTimes.length : item.progress.stage;
    const effectiveReadyNow = chartIsFresher ? pendingSignal !== null : item.progress.readyNow;
    const effectiveDirection = chartIsFresher ? chartProgressDirection : item.progress.direction;
    const formingAgainstPattern =
      !effectiveReadyNow && effectiveDirection !== null && liveDir !== null && liveDir !== effectiveDirection;
    const stepSize = 100 / item.progress.totalStages;
    const elapsedFraction = formingAgainstPattern ? 0 : Math.min(1, (60 - secondsToMinuteClose) / 60);
    const percent =
      isCancelled || effectiveReadyNow ? 100 : Math.min(100, Math.round(effectiveStage * stepSize + stepSize * elapsedFraction * 0.9));
    const barColor = isCancelled
      ? 'bg-slate-500'
      : effectiveReadyNow
        ? effectiveDirection === 'CALL'
          ? 'bg-emerald-400'
          : 'bg-rose-400'
        : 'bg-sky-500';
    return (
      <button
        key={key}
        type="button"
        onClick={() => {
          setStrategyMode(item.strategyId);
          loadChartFor(item.activeId, item.strategyId, SCAN_DAYS);
          setShowAssetPicker(false);
        }}
        className={`flex flex-col gap-1 rounded-lg border px-3 py-2 text-sm text-left transition-colors ${
          isActiveChartRow ? 'ring-2 ring-sky-400' : ''
        } ${
          isCancelled
            ? 'font-bold bg-slate-800/80 border-slate-500 text-slate-300'
            : effectiveReadyNow
              ? `font-bold animate-pulse ${
                  effectiveDirection === 'CALL'
                    ? 'bg-emerald-600/20 border-emerald-500 text-emerald-300'
                    : 'bg-rose-600/20 border-rose-500 text-rose-300'
                }`
              : 'border-slate-700 text-slate-300 hover:bg-slate-900'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="truncate">
            {isActiveChartRow && (
              <span className="mr-1.5 text-sky-400" title="Gráfico aberto na tela">
                📍
              </span>
            )}
            {item.assetName} <span className="text-slate-500 font-normal">· {item.strategyName}</span>
            {item.stats && (
              <span className="ml-2 text-slate-500 font-normal" title="Placar dessa estratégia nesse ativo hoje">
                ({item.stats.wins}W {item.stats.losses}L hoje)
              </span>
            )}
            {!isCancelled && effectiveDirection && (
              <span className={`ml-2 font-semibold ${effectiveDirection === 'CALL' ? 'text-emerald-400' : 'text-rose-400'}`}>
                {effectiveDirection === 'CALL' ? '⬆ CALL' : '⬇ PUT'}
              </span>
            )}
          </span>
          <span className="shrink-0 whitespace-nowrap">
            {isCancelled
              ? '❌ Não entre'
              : effectiveReadyNow
                ? `Entrada em ${secondsToMinuteClose}s`
                : formingAgainstPattern
                  ? `${effectiveStage}ª confirmação de ${item.progress.totalStages} · vela atual contra`
                  : `${effectiveStage}ª confirmação de ${item.progress.totalStages} · ${percent}%`}
          </span>
        </div>
        <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
          <div
            className={`h-full rounded-full transition-all duration-500 ${formingAgainstPattern ? 'bg-amber-500' : barColor}`}
            style={{ width: `${percent}%` }}
          />
        </div>
      </button>
    );
  }

  /** Versao simplificada de uma linha da watchlist (mockup v2, card "Estratégias se formando"):
   * so o nome do ativo, a sub-estrategia, uma barra de progresso e "X de Y" — sem %, sem
   * CALL/PUT, sem placar. A versao com todos os detalhes (renderWatchlistRow) continua no
   * seletor de ativo do cabecalho do grafico. */
  function renderSimpleWatchlistRow(key: string, item: WatchlistItem) {
    const isActiveChartRow = item.activeId === watchingAssetId && item.strategyId === strategyMode;
    const chartIsFresher = isActiveChartRow && chartProgressTotalStages === item.progress.totalStages;
    const effectiveStage = chartIsFresher ? chartSetupCandleTimes.length : item.progress.stage;
    const effectiveReadyNow = chartIsFresher ? pendingSignal !== null : item.progress.readyNow;
    const percent = effectiveReadyNow ? 100 : Math.min(100, Math.round((effectiveStage / item.progress.totalStages) * 100));
    return (
      <button
        key={key}
        type="button"
        onClick={() => {
          setStrategyMode(item.strategyId);
          loadChartFor(item.activeId, item.strategyId, SCAN_DAYS);
        }}
        className={`w-full flex items-center justify-between gap-3 text-left rounded-lg -mx-1 px-1 py-1 hover:bg-slate-800/50 ${
          isActiveChartRow ? 'ring-1 ring-sky-400' : ''
        }`}
      >
        <div className="min-w-0">
          <div className="font-semibold text-sm text-slate-100 truncate">{item.assetName}</div>
          <div className="text-xs text-slate-500 truncate">{item.strategyName}</div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <div className="w-24 sm:w-32 h-2 bg-slate-800 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full ${effectiveReadyNow ? 'bg-emerald-400' : 'bg-cyan-400'}`}
              style={{ width: `${percent}%` }}
            />
          </div>
          <span className="text-xs text-slate-400 whitespace-nowrap">
            {effectiveReadyNow ? 'pronta' : `${effectiveStage} de ${item.progress.totalStages}`}
          </span>
        </div>
      </button>
    );
  }

  const resolvedOrders = activeOrders.filter((o) => o.status !== 'OPEN');
  const lastOrder = resolvedOrders.length > 0 ? resolvedOrders[resolvedOrders.length - 1]! : null;

  return (
    <div className="flex flex-col max-w-xl mx-auto w-full pb-6 desk:max-w-none desk:mx-0 desk:px-4 desk:pt-3 desk:grid desk:grid-cols-[minmax(0,1fr)_340px] desk:gap-x-4 desk:items-start">
      {/* Coluna principal (desktop): ativo/relogio/robo/grafico/sinal/entradas abertas. No
          celular e so a sequencia normal de cima pra baixo (o grid de 2 colunas so ativa a
          partir do breakpoint "desk"). */}
      <div className="flex flex-col min-w-0">
      {/* Notificacao de resultado — igual ao site oficial, aparece flutuando por cima de tudo
          quando a corretora confirma o fechamento da entrada, some sozinha depois de alguns
          segundos. Nao depende do usuario estar olhando o card "Ultima operacao" pra saber. */}
      {resultToast && (
        <div className="fixed top-3 left-1/2 -translate-x-1/2 z-50">
          <div
            className={`px-4 py-2.5 rounded-xl shadow-lg border font-bold text-sm flex items-center gap-2 ${
              resultToast.status === 'WIN'
                ? 'bg-emerald-600 border-emerald-400 text-white'
                : resultToast.status === 'LOSS'
                  ? 'bg-rose-600 border-rose-400 text-white'
                  : 'bg-slate-700 border-slate-500 text-white'
            }`}
          >
            <span className="text-base">{resultToast.status === 'WIN' ? '✅' : resultToast.status === 'LOSS' ? '❌' : '➖'}</span>
            {resultToast.status === 'WIN' ? 'GANHOU' : resultToast.status === 'LOSS' ? 'PERDEU' : 'EMPATOU'}
            {resultToast.pnl !== undefined && (
              <span>{resultToast.pnl >= 0 ? `+${formatMoney(resultToast.pnl)}` : formatMoney(resultToast.pnl)}</span>
            )}
          </div>
        </div>
      )}

      {/* Linha do ativo: nome (abre o seletor de oportunidades do ranking) + M1 + AO VIVO. */}
      <div className="mx-3 sm:mx-6 mt-3 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setShowAssetPicker((v) => !v)}
          className="flex items-center gap-1.5 font-bold text-base min-w-0"
        >
          <span className="truncate">{nameOf(selectedAssetId) || 'Escolha um ativo'}</span>
          <span className={`text-slate-400 transition-transform shrink-0 ${showAssetPicker ? 'rotate-180' : ''}`}>⌄</span>
        </button>
        <div className="flex items-center gap-2 text-xs shrink-0">
          <span className="rounded-md border border-slate-700 px-2 py-1 font-semibold text-slate-300">M1</span>
          {watchingAssetId !== null && isLive && (
            <span className="flex items-center gap-1 rounded-full bg-emerald-950/60 px-2 py-1 font-medium text-emerald-400">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" /> AO VIVO
            </span>
          )}
        </div>
      </div>

      {/* Seletor de oportunidades do ranking — trocar pra outro ativo/estrategia (mesma lista
          reaproveitada no card "Estrategias se formando" mais abaixo). */}
      {showAssetPicker && (
        <div className="mx-3 sm:mx-6 mt-2 rounded-xl border border-slate-800 bg-slate-900 max-h-56 overflow-y-auto p-2">
          {sortedWatchlist.length === 0 ? (
            <div className="px-1 py-2 text-xs text-slate-500">Nenhuma oportunidade no ranking no momento.</div>
          ) : (
            <div className="flex flex-col gap-1.5">{sortedWatchlist.map(([key, item]) => renderWatchlistRow(key, item))}</div>
          )}
        </div>
      )}

      {/* Relogio ao vivo + atraso de 2s: pedido explicito — ajuda a ver exatamente o horario da
          entrada (mesmo relogio usado pra calcular tudo no resto da tela, nunca "confia" no
          grafico, que pode ter alguns ms de atraso de rede) e deixa ligar/desligar a entrada
          atrasada (ver placeOrder: quando ligado, o clique em Comprar/Vender so dispara de
          verdade faltando 2s pro minuto fechar, nao no instante do clique). */}
      <div className="mx-3 sm:mx-6 mt-2 rounded-xl border border-slate-800 bg-slate-900/60 px-3 py-2 flex items-center justify-between gap-2 text-xs">
        <span className="flex items-center gap-2 text-slate-300">
          <span className="text-sm">🕐</span>
          <span className="font-mono text-sm font-semibold text-slate-100 tabular-nums">
            {now.toLocaleTimeString('pt-BR', { hour12: false })}
          </span>
          <span className={secondsToMinuteClose <= 5 ? 'text-amber-400 font-semibold' : 'text-slate-500'}>
            {secondsToMinuteClose}s p/ fechar
          </span>
        </span>
        <label className="flex items-center gap-1.5 cursor-pointer select-none shrink-0">
          <span className="text-slate-400 whitespace-nowrap">Entrar 2s antes</span>
          <input
            type="checkbox"
            checked={!!settings?.delayedEntryEnabled}
            onChange={(e) => updateSettingsQuick({ delayedEntryEnabled: e.target.checked })}
            className="accent-sky-500 h-3.5 w-3.5"
          />
        </label>
      </div>

      {/* Entrada com atraso de 2s ja armada — mostra a direcao e uma contagem regressiva ate o
          disparo de verdade, com opcao de cancelar antes que saia. */}
      {scheduledOrder && (
        <div
          className={`mx-3 sm:mx-6 mt-2 rounded-xl px-3 py-2 flex items-center justify-between gap-2 text-xs font-semibold ${
            scheduledOrder.direction === 'CALL' ? 'bg-emerald-600/20 border border-emerald-600 text-emerald-300' : 'bg-rose-600/20 border border-rose-600 text-rose-300'
          }`}
        >
          <span>
            ⏳ Entrada agendada ({scheduledOrder.direction === 'CALL' ? 'COMPRA' : 'VENDA'}) — disparando em{' '}
            {Math.max(0, scheduledOrder.fireAtSec - Math.floor(now.getTime() / 1000))}s
          </span>
          <button type="button" onClick={cancelScheduledOrder} className="underline underline-offset-2 shrink-0">
            Cancelar
          </button>
        </div>
      )}

      {/* Barra do robo — so avisa (estrategia/ativo escolhidos automaticamente pelo ranking em
          segundo plano); a entrada continua exigindo clique manual em Comprar/Vender mais
          abaixo, nenhuma ordem e enviada sozinha por essa barra. */}
      <div className="mx-3 sm:mx-6 mt-2 rounded-xl border border-slate-800 bg-slate-900/60 px-3 py-2 flex items-center justify-between gap-2 text-xs">
        <span className="flex items-center gap-1.5 text-slate-300 min-w-0 truncate">
          <span className="text-sm shrink-0">🤖</span>
          Robô:{' '}
          {pendingSignal ? (
            <strong className="text-emerald-400 animate-pulse">ENTRADA AGORA ({pendingSignal === 'CALL' ? 'COMPRA' : 'VENDA'})</strong>
          ) : scanStatus === 'scanning' ? (
            'verificando...'
          ) : (
            'aguardando confirmação'
          )}
        </span>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => runFullScan()}
            disabled={scanStatus === 'scanning'}
            title="Verificar de novo agora"
            className="rounded-md border border-slate-700 text-slate-300 hover:bg-slate-800 disabled:opacity-50 px-1.5 py-1"
          >
            🔄
          </button>
          <button
            type="button"
            onClick={() => settings && updateSettingsQuick({ robotActive: !settings.robotActive })}
            title={settings?.robotActive ? 'Pausar robô' : 'Retomar robô'}
            className={`rounded-md px-1.5 py-1 font-semibold ${
              settings?.robotActive ? 'bg-rose-700 hover:bg-rose-600 text-white' : 'bg-emerald-700 hover:bg-emerald-600 text-white'
            }`}
          >
            {settings?.robotActive ? '⏸' : '▶'}
          </button>
        </div>
      </div>
      {scanStatus === 'error' && (
        <div className="mx-3 sm:mx-6 mt-1 text-xs text-rose-400">Falha ao verificar os ativos — toque no 🔄 pra tentar de novo.</div>
      )}
      {chartError && <div className="mx-3 sm:mx-6 mt-1 text-xs text-rose-400">{chartError}</div>}

      {/* Grafico — sem cabecalho proprio agora (o nome do ativo/M1/AO VIVO ja ficam na linha
          acima, fora do card). */}
      <div className="mx-3 sm:mx-6 mt-2 rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
        <div className="h-64 sm:h-80 desk:h-[460px]">
          {candles.length > 0 ? (
            <CandleChart ref={chartRef} candles={candles} liveCandle={liveCandle} markers={markers} activeOrders={activeOrderLines} srLevels={srLevels} fill />
          ) : (
            <div className="h-full flex items-center justify-center text-sm text-slate-500 px-4 text-center">
              {loadingChart || scanStatus === 'scanning' ? 'Carregando...' : 'Aguardando a verificação inicial...'}
            </div>
          )}
        </div>
      </div>

      {pendingSignal && (
        <div
          className={`mx-3 sm:mx-6 mt-3 rounded-xl px-4 py-2.5 flex items-center gap-2 text-sm font-bold animate-pulse ${
            pendingSignal === 'CALL' ? 'bg-emerald-600/90 text-white' : 'bg-rose-600/90 text-white'
          }`}
        >
          <span className="text-base">🔔</span>
          ENTRADA AGORA — {pendingSignal === 'CALL' ? 'COMPRA (CALL)' : 'VENDA (PUT)'}
        </div>
      )}

      {/* Acompanhamento das entradas manuais enviadas (pode haver 2+ simultaneas no mesmo
          ativo): preco de entrada, tempo restante ate a vela de expiracao fechar, se esta no
          lucro/prejuizo AGORA e quanto rende/perde no payout vigente — ate o resultado real
          (WIN/LOSS/DOJI) chegar da corretora. */}
      {visibleBannerOrders.length > 0 && (
        <div className="mx-3 sm:mx-6 mt-3 rounded-xl border border-slate-800 bg-slate-900 p-3 text-xs text-slate-300 space-y-1.5">
          {visibleBannerOrders.length > 1 && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-bold pb-1.5 border-b border-slate-700/60">
              <span>{visibleBannerOrders.length} entradas</span>
              {openOrders.length > 0 && (
                <>
                  <span>
                    Em jogo: <span className="text-white">{formatMoney(totalOpenAmount)}</span>
                  </span>
                  <span className="text-emerald-400">Se tudo WIN: +{formatMoney(totalEstimatedGain)}</span>
                </>
              )}
              {visibleBannerOrders.some((o) => o.status !== 'OPEN') && (
                <span className={totalRealizedPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  Resultado total: {totalRealizedPnl >= 0 ? `+${formatMoney(totalRealizedPnl)}` : formatMoney(totalRealizedPnl)}
                </span>
              )}
            </div>
          )}

          {visibleBannerOrders.map((order) => {
            const secondsToExpiry = order.expiresAt - Math.floor(now.getTime() / 1000);
            const isInProfitNow =
              currentPrice !== null
                ? order.direction === 'CALL'
                  ? currentPrice > order.entryPrice
                  : currentPrice < order.entryPrice
                : null;
            const estimatedGain = order.payoutPercentage !== null ? order.amount * order.payoutPercentage : null;
            return (
              <div key={order.signalId} className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-bold">
                  {order.direction === 'CALL' ? '⬆ COMPRA' : '⬇ VENDA'} @ {formatPrice(order.entryPrice)} ({formatMoney(order.amount)})
                </span>
                {order.status === 'OPEN' ? (
                  <>
                    <span>
                      Expira em <span className="font-semibold text-white">{formatCountdown(secondsToExpiry)}</span>
                    </span>
                    {isInProfitNow !== null && (
                      <span className={`font-semibold ${isInProfitNow ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {isInProfitNow ? '▲ no lucro' : '▼ no prejuízo'}
                      </span>
                    )}
                    <span>
                      Se WIN: <span className="font-semibold text-emerald-400">{estimatedGain !== null ? `+${formatMoney(estimatedGain)}` : '—'}</span>
                    </span>
                  </>
                ) : (
                  <span
                    className={`font-bold ${
                      order.status === 'WIN' ? 'text-emerald-400' : order.status === 'LOSS' ? 'text-rose-400' : 'text-slate-400'
                    }`}
                  >
                    {order.status}
                    {order.pnl !== undefined && <span className="ml-1">{order.pnl >= 0 ? `+${formatMoney(order.pnl)}` : formatMoney(order.pnl)}</span>}
                  </span>
                )}
              </div>
            );
          })}
        </div>
      )}

      </div>

      {/* Coluna lateral (desktop): estrategias em formacao + ultima operacao, lado a lado com a
          coluna principal em vez de empilhadas embaixo do grafico (so a partir do breakpoint
          "desk" — no celular essa div vira so uma continuacao normal da coluna unica). */}
      <div className="flex flex-col">
      {/* Estrategias se formando — colapsavel: o cabecalho (chevron) liga/desliga o card
          inteiro, e "Ver todas"/"Ver menos" alterna entre so as 2 mais perto de confirmar e a
          lista inteira. Visual simplificado (so a barra + "X de Y") — a versao detalhada (com
          %, CALL/PUT, placar) continua no seletor de ativo acima (renderWatchlistRow). */}
      <div className="mx-3 sm:mx-6 mt-3 desk:mt-0 rounded-xl border border-slate-800 bg-slate-900 overflow-hidden">
        <button
          type="button"
          onClick={() => setWatchlistCardOpen((v) => !v)}
          className="w-full flex items-center justify-between px-4 py-3"
        >
          <span className="flex items-center gap-2 font-bold text-sm text-slate-100">
            <span className="text-lg">📑</span> Estratégias se formando
            {sortedWatchlist.length > 0 && (
              <span className="flex items-center justify-center h-5 w-5 rounded-full bg-cyan-400 text-slate-950 text-[11px] font-bold">
                {sortedWatchlist.length}
              </span>
            )}
          </span>
          <span className={`text-slate-400 transition-transform shrink-0 ${watchlistCardOpen ? 'rotate-180' : ''}`}>⌃</span>
        </button>

        {watchlistCardOpen && (
          <div className="px-4 pb-4 space-y-3">
            {sortedWatchlist.length === 0 ? (
              <div className="text-xs text-slate-500 py-1">
                Nenhuma em formação no momento — vigiando os {scanRanking.length || 0} ativos do ranking em segundo plano.
              </div>
            ) : (
              <>
                {(watchlistShowAll ? sortedWatchlist : sortedWatchlist.slice(0, 2)).map(([key, item]) => renderSimpleWatchlistRow(key, item))}
                {sortedWatchlist.length > 2 && (
                  <button
                    type="button"
                    onClick={() => setWatchlistShowAll((v) => !v)}
                    className="text-xs font-medium text-sky-400 hover:text-sky-300"
                  >
                    {watchlistShowAll ? 'Ver menos' : `Ver todas (${sortedWatchlist.length})`}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Ultima operacao — barra fina, a mais recente ja RESOLVIDA entre as entradas desta sessao. */}
      {lastOrder && (
        <div
          className={`mx-3 sm:mx-6 mt-3 rounded-xl border-l-4 bg-slate-900 px-4 py-2.5 flex items-center justify-between text-sm ${
            lastOrder.status === 'WIN' ? 'border-emerald-500' : lastOrder.status === 'LOSS' ? 'border-rose-500' : 'border-slate-500'
          }`}
        >
          <span className="text-slate-300">
            Última operação: <span className="font-bold text-slate-100">{lastOrder.direction === 'CALL' ? 'COMPRA' : 'VENDA'}</span>
          </span>
          <span
            className={`font-bold ${
              lastOrder.status === 'WIN' ? 'text-emerald-400' : lastOrder.status === 'LOSS' ? 'text-rose-400' : 'text-slate-400'
            }`}
          >
            {lastOrder.pnl !== undefined ? (lastOrder.pnl >= 0 ? `+${formatMoney(lastOrder.pnl)}` : formatMoney(lastOrder.pnl)) : lastOrder.status}
          </span>
        </div>
      )}

      {/* Entrada manual + botoes — pedido explicito do usuario: ficar do LADO DIREITO do
          grafico (na coluna lateral, junto com estrategias/ultima operacao) em vez de embaixo
          ocupando a largura toda, pra facilitar de fazer a entrada olhando os dois ao mesmo
          tempo. Empilha em 1 coluna a partir do "desk" (a coluna lateral so tem ~340px, 3
          campos ou 2 botoes lado a lado nao cabem bem) — no celular continua em linha, igual
          antes. Clique SEMPRE explicito do usuario, nunca automatico (ver comentario no topo
          do arquivo). DEMO/REAL mudou pro cabecalho (dropdown) — ver Header.tsx. */}
      <div className="mx-3 sm:mx-6 mt-3 grid grid-cols-3 desk:grid-cols-1 desk:gap-2 gap-2 text-xs">
        <label className="rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 block">
          <div className="text-slate-500">Entrada</div>
          <input
            type="number"
            min={5}
            value={settings?.entryAmount ?? ''}
            onChange={(e) => updateSettingsQuick({ entryAmount: Math.max(5, Number(e.target.value)) })}
            className="w-full bg-transparent font-bold text-sm text-slate-100 focus:outline-none"
          />
        </label>
        <div className="rounded-xl border border-slate-800 bg-slate-900 px-3 py-2">
          <div className="text-slate-500">Expiração</div>
          <div className="font-bold text-sm text-slate-100">1 min</div>
        </div>
        <label className="rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 block">
          <div className="text-slate-500">Gale</div>
          <select
            value={settings?.galeEnabled ? settings.galeMaxLevels : 0}
            onChange={(e) => changeGale(Number(e.target.value) as 0 | 1 | 2)}
            className="w-full bg-transparent font-bold text-sm text-slate-100 focus:outline-none"
          >
            <option value={0} className="bg-slate-900">Sem gale</option>
            <option value={1} className="bg-slate-900">Gale 1</option>
            <option value={2} className="bg-slate-900">Gale 2</option>
          </select>
        </label>
      </div>

      <div className="mx-3 sm:mx-6 mt-3 grid grid-cols-2 desk:grid-cols-1 gap-3 desk:gap-2">
        <button
          type="button"
          onClick={() => placeOrder('PUT')}
          disabled={orderStatus === 'placing'}
          className={`rounded-xl py-3.5 text-base font-bold tracking-wide transition-colors disabled:opacity-50 ${
            pendingSignal === 'PUT' ? 'bg-rose-500 ring-2 ring-rose-300 animate-pulse' : 'bg-rose-600 hover:bg-rose-500'
          }`}
        >
          ↓ VENDER
        </button>
        <button
          type="button"
          onClick={() => placeOrder('CALL')}
          disabled={orderStatus === 'placing'}
          className={`rounded-xl py-3.5 text-base font-bold tracking-wide transition-colors disabled:opacity-50 ${
            pendingSignal === 'CALL' ? 'bg-emerald-500 ring-2 ring-emerald-300 animate-pulse' : 'bg-emerald-600 hover:bg-emerald-500'
          }`}
        >
          ↑ COMPRAR
        </button>
      </div>

      {orderMessage && (
        <div className={`mx-3 sm:mx-6 mt-2 text-xs ${orderStatus === 'placed' ? 'text-emerald-400' : 'text-rose-400'}`}>{orderMessage}</div>
      )}
      </div>
    </div>
  );
}

