// 和风天气（QWeather）语音天气服务
//
// 在语音分流中优先于 AI 兜底命中天气查询，直接调用和风新版 v1 实况 / 每日预报接口
// 取结构化数据，复用现有 PlaybackCoordinator + SpeechService 完成「打断 → TTS 播报 →
// 恢复音乐」闭环，回答不依赖大模型联网搜索。

import type { ConfigManager } from '../config/manager';
import type { PlaybackCoordinator, InteractionToken } from '../playback/coordinator';
import type { SpeechService, SpeechResult } from '../chat/speech';
import { fetchJSON } from '../utils/http';
import type { WeatherConfig } from '../types';

/** 和风 v1 实况返回结构（仅保留播报所需字段）。 */
interface V1Current {
  condition?: { text?: string };
  temperature?: { value?: number };
  feelsLike?: { value?: number };
  /** 相对湿度，0~1 小数。 */
  humidity?: number;
  wind?: { direction?: { compass?: string }; scale?: number };
}

/** 和风 v1 每日预报单日（仅保留播报所需字段）。 */
interface V1Day {
  forecastStartTime?: string;
  temperatureMax?: { value?: number };
  temperatureMin?: { value?: number };
  daytime?: {
    condition?: { text?: string };
    wind?: { direction?: { compass?: string }; scale?: number };
    precipitation?: { type?: string };
  };
  nighttime?: {
    condition?: { text?: string };
    precipitation?: { type?: string };
  };
}

/** 和风 v1 每日预报返回结构。 */
interface V1Daily {
  days?: V1Day[];
}

/** 和风 v1 空气质量指数（本地 AQI / 通用 QAQI 之一）。 */
interface V1AirIndex {
  code?: string;
  aqiDisplay?: string;
  category?: string;
  primaryPollutant?: { name?: string } | null;
}

/** 和风 v1 实时空气质量返回结构。 */
interface V1AirCurrent {
  indexes?: V1AirIndex[];
}

/** 和风 v1 空气质量每日预报单日。 */
interface V1AirDay {
  forecastStartTime?: string;
  indexes?: V1AirIndex[];
}

/** 和风 v1 空气质量每日预报返回结构。 */
interface V1AirDaily {
  days?: V1AirDay[];
}

/** 和风 v7 分钟级降水（临近预报）返回结构。 */
interface V7Minutely {
  code?: string;
  summary?: string;
  minutely?: { fxTime?: string; precip?: string; type?: string }[];
}

/** 和风 GeoAPI /geo/v2/city/lookup 返回结构（仅保留解析所需字段）。 */
interface GeoLocation {
  id: string;
  name?: string;
  lat?: string;
  lon?: string;
}
interface GeoResponse {
  code: string;
  location?: GeoLocation[];
}

/** 坐标缓存条目（内存 + 持久化两层）。savedAt 便于后续做过期清理。 */
interface GeoCacheEntry {
  lat: string;
  lon: string;
  cityName: string;
  savedAt: number;
}
type GeoPersistedMap = Record<string, GeoCacheEntry>;

/** 持久化坐标缓存的 storage 键；坐标是城市地理属性，与 host / 凭据解耦。 */
const STORAGE_KEY_GEO = 'weather_geo:v1';

/** 天气意图关键词；命中即视为天气查询。避免误杀点歌，故不收录「歌/唱/播」。 */
const WEATHER_PATTERN =
  /(天气|气温|温度|几度|多少度|摄氏度|冷不冷|热不热|下雨|雨量|降水|有雨|下雪|降雪|有雪|晴天|阴天|多云|刮风|风力|风向|风级|几级风|级风|几级|湿度|雾霾|雾霾|空气|空气质量|污染|aqi|AQI|天气怎么样|天气如何)/;

/** 问句中需要剥离的时间、天气意图、疑问语气词，剩余片段作为城市候选。 */
const LOCATION_STRIP: RegExp[] = [
  // 时间 / 时段
  /今天|明天|明日|后天|大后天|今晚|今夜|下午|晚上|白天|未来|接下来|最近|这几天|几天|一周|三天|什么时候|啥时候|哪天|哪一天|何时|现在|马上|立刻|一会儿|一会|几分钟|五分钟|半小时|短时/g,
  // 天气意图与疑问（「空气质量」整体前置，避免先切「空气」残留「质量」）
  /天气|气温|温度|几度|多少度|摄氏度|冷不冷|热不热|下雨|雨量|降水|有雨|下雪|降雪|有雪|晴天|阴天|多云|刮风|风力|风向|风级|几级风|级风|几级|湿度|雾霾|空气质量|空气|质量|污染|aqi|怎么样|如何|会不会|多少/gi,
  // 语气助词 / 连接词 / 助动词
  /吗|呢|啊|呀|吧|的|了|是|在|有|和|跟|与|请问|一下|不|会|下|能/g,
];

/**
 * 从语音问句里剥离天气意图、时间与语气词，抽出城市候选片段。
 * 剥离后为空或过短（问句未提到地点）返回 null，交由配置默认城市兜底，
 * 不再把整句问句当城市名请求 GeoAPI（历史 400 No Such Location 的根因）。
 */
export function extractLocationQuery(text: string): string | null {
  let t = (text || '').trim();
  if (!t) return null;
  for (const re of LOCATION_STRIP) t = t.replace(re, '');
  t = t.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').trim();
  if (t.length < 2) return null;
  return t;
}

/** 预报目标时段；null 表示实况查询。 */
type ForecastTarget = 'today' | 'tomorrow' | 'dayAfter' | 'multi' | 'rainWhen';

/** 空气质量查询时段；'now' 为实况查询。 */
type AirTarget = 'now' | 'today' | 'tomorrow' | 'dayAfter' | 'multi';

type SingleTarget = 'today' | 'tomorrow' | 'dayAfter';

const TARGET_OFFSET: Record<SingleTarget, number> = {
  today: 0,
  tomorrow: 1,
  dayAfter: 2,
};

const TARGET_LABEL: Record<SingleTarget, string> = {
  today: '今天',
  tomorrow: '明天',
  dayAfter: '后天',
};

const MULTI_LABELS = ['今天', '明天', '后天'];

/** 「什么时候 / 哪天 / 何时」类疑问词，用于识别何时下雨 / 雪的查询。 */
const WHEN_WORD = /(什么时候|啥时候|哪天|哪一天|何时|哪会)/;
/** 雨雪相关词。 */
const PRECIP_WORD = /(下雨|下雪|雨|雪)/;

/**
 * 识别问句属于哪一类预报；不含预报时间词时返回 null（按实况处理）。
 * 顺序：何时下雨/雪 → 后天 → 明天 → 今日 → 多日汇总。
 */
export function classifyForecast(text: string): ForecastTarget | null {
  const t = text || '';
  if (WHEN_WORD.test(t) && PRECIP_WORD.test(t)) return 'rainWhen';
  if (/后天|大后天/.test(t)) return 'dayAfter';
  if (/明天|明日/.test(t)) return 'tomorrow';
  if (/今天(下午|晚上|白天)?|今晚|今夜/.test(t)) return 'today';
  if (/未来|接下来|最近|这几天|几天|一周|三天/.test(t)) return 'multi';
  return null;
}

/** 空气质量相关词（大小写不敏感匹配 AQI）。 */
const AIR_WORD = /(空气质量|空气|雾霾|霾|污染|aqi)/i;

/**
 * 识别空气质量问句及其时段；非空气类问句返回 null。
 * 无预报时间词时按实况（'now'）处理。
 */
export function classifyAir(text: string): AirTarget | null {
  const t = text || '';
  if (!AIR_WORD.test(t)) return null;
  if (/后天|大后天/.test(t)) return 'dayAfter';
  if (/明天|明日/.test(t)) return 'tomorrow';
  if (/今天(下午|晚上|白天)?|今晚|今夜/.test(t)) return 'today';
  if (/未来|接下来|最近|这几天|几天|一周|三天/.test(t)) return 'multi';
  return 'now';
}

/** 短时临近词：分钟级降水只覆盖未来约两小时，区别于多日找雨。 */
const MINUTE_WORD =
  /(马上|立刻|临近|近两小时|接下来几分钟|几分钟后|一会儿|一会|几分钟|五分钟|15分钟|半小时后|现在会不会|什么时候停|雨什么时候停|什么时候雨停)/;
const MINUTE_PRECIP = /(雨|降水|雪)/;

/** 是否为临近（分钟级）降水查询：需同时含短时临近词与降水词。 */
export function isMinuteQuery(text: string): boolean {
  const t = text || '';
  return MINUTE_WORD.test(t) && MINUTE_PRECIP.test(t);
}

/** 坐标：经度,纬度（十进制，可带空格）。 */
const COORDS_RE = /^-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?$/;

/** 识别地点输入类型：LocationID（纯数字）/ 经纬度 / 城市名。 */
export function locationKind(raw: string): 'id' | 'coords' | 'geo' {
  const t = (raw || '').trim();
  if (/^\d+$/.test(t)) return 'id';
  if (COORDS_RE.test(t)) return 'coords';
  return 'geo';
}

/** v1 风向方位代码 → 中文风向。 */
const COMPASS_CN: Record<string, string> = {
  n: '北风',
  nne: '东北偏北风',
  ne: '东北风',
  ene: '东北偏东风',
  e: '东风',
  ese: '东南偏东风',
  se: '东南风',
  sse: '东南偏南风',
  s: '南风',
  ssw: '西南偏南风',
  sw: '西南风',
  wsw: '西南偏西风',
  w: '西风',
  wnw: '西北偏西风',
  nw: '西北风',
  nnw: '西北偏北风',
};

function roundTemp(value: number | undefined): number {
  return Math.round(Number(value));
}

/** 单日现象文本：优先白天，缺省取夜间。 */
function dayText(day: V1Day): string {
  return day.daytime?.condition?.text || day.nighttime?.condition?.text || '';
}

/** 单日风向风力文案。 */
function dayWind(day: V1Day): string {
  const w = day.daytime?.wind;
  const cn = COMPASS_CN[w?.direction?.compass || ''] || '';
  if (!cn || w?.scale === undefined) return '';
  return `${cn}${w.scale}级风`;
}

/** 选取播报用空气质量指数：优先本地 AQI（非 qaqi），缺省取首条。 */
function pickAirIndex(indexes?: V1AirIndex[]): V1AirIndex | undefined {
  if (!indexes || !indexes.length) return undefined;
  return indexes.find((i) => i.code !== 'qaqi') || indexes[0];
}

/** 拼装单日空气质量播报文案。 */
function airLine(label: string, day: V1AirDay): string {
  const idx = pickAirIndex(day.indexes);
  if (!idx) return `${label}暂无空气质量数据。`;
  const aqi = idx.aqiDisplay ? `AQI ${idx.aqiDisplay}` : '';
  const poll = idx.primaryPollutant?.name ? `首要污染物${idx.primaryPollutant.name}` : '';
  const head = idx.category ? `${label}空气质量${idx.category}` : `${label}空气质量`;
  const mid = [aqi, poll].filter(Boolean).join('，');
  return mid ? `${head}，${mid}。` : `${head}。`;
}

/** 判断问句是否在问「会不会下雨 / 下雪」；返回雨雪类型，非此类问句返回 null。 */
function precipKind(text: string): 'rain' | 'snow' | null {
  if (!/有雨|下雨|下雨吗|降水|下雪|降雪|会下雪|会下雨|有雪/.test(text)) return null;
  return text.includes('雪') ? 'snow' : 'rain';
}

/** 单日降水类型集合（白天 + 夜间）。 */
function precipTypes(day: V1Day): string[] {
  const out: string[] = [];
  if (day.daytime?.precipitation?.type) out.push(day.daytime.precipitation.type);
  if (day.nighttime?.precipitation?.type) out.push(day.nighttime.precipitation.type);
  return out;
}

/** 当日是否含雨 / 雪（综合降水类型与现象文本）。 */
function dayHasPrecip(day: V1Day, kind: 'rain' | 'snow'): boolean {
  const types = precipTypes(day);
  const text = dayText(day);
  if (kind === 'snow') return types.includes('snow') || text.includes('雪');
  return (
    types.some((t) => t === 'rain' || t === 'snow' || t === 'ice' || t === 'mixed') ||
    text.includes('雨') ||
    text.includes('雪')
  );
}

/** 取命中降水时段的现象文本；现象文本不含雨雪词（昼夜不一致 / 类型命中）时回退笼统雨雪词，避免拼出「有阴」这类无意义文案。 */
function precipLabel(day: V1Day, kind: 'rain' | 'snow'): string {
  const dayText = day.daytime?.condition?.text || '';
  const nightText = day.nighttime?.condition?.text || '';
  const hitText = (txt: string): boolean =>
    kind === 'snow' ? txt.includes('雪') : txt.includes('雨') || txt.includes('雪');
  if (hitText(dayText)) return dayText;
  if (hitText(nightText)) return nightText;
  return kind === 'snow' ? '雪' : '雨';
}

/** 拼装单日播报文案。 */
function dayLine(label: string, day: V1Day, kind: 'rain' | 'snow' | null): string {
  const temp = `气温${roundTemp(day.temperatureMin?.value)}到${roundTemp(day.temperatureMax?.value)}摄氏度`;
  const wind = dayWind(day);
  const tail = [temp, wind].filter(Boolean).join('，');
  const text = dayText(day);

  if (kind === 'snow') {
    return dayHasPrecip(day, 'snow')
      ? `${label}有${precipLabel(day, 'snow')}，${tail}。`
      : `${label}没有雪，${text}，${temp}。`;
  }
  if (kind === 'rain') {
    return dayHasPrecip(day, 'rain')
      ? `${label}有${precipLabel(day, 'rain')}，${tail}。`
      : `${label}没有雨，${text}，${temp}。`;
  }
  return `${label}，${text}，${tail}。`;
}

/** 「何时下雨/雪」：扫预报找第一个含雨/雪的天；预报期内都没有则明确告知。 */
function buildRainWhenReply(items: V1Day[], kind: 'rain' | 'snow'): string {
  const idx = items.findIndex((it) => dayHasPrecip(it, kind));
  if (idx < 0) {
    return kind === 'snow' ? '未来三天都没有雪。' : '未来三天都没有雨。';
  }
  const label = MULTI_LABELS[idx] ?? `第${idx + 1}天`;
  const it = items[idx];
  const temp = `气温${roundTemp(it.temperatureMin?.value)}到${roundTemp(it.temperatureMax?.value)}摄氏度`;
  const precip = `有${precipLabel(it, kind)}`;
  return `${label}${precip}，${temp}。`;
}

/** 拼装预报播报文案（纯函数，便于单测）。 */
export function buildDailyReply(
  items: V1Day[],
  target: ForecastTarget,
  rawText: string,
): string {
  if (!items || !items.length) throw new Error('empty daily payload');
  const kind = precipKind(rawText);

  if (target === 'rainWhen') {
    return buildRainWhenReply(items, kind ?? 'rain');
  }

  if (target === 'multi') {
    const lines = items.slice(0, MULTI_LABELS.length).map((item, i) =>
      dayLine(MULTI_LABELS[i] ?? `第${i + 1}天`, item, kind),
    );
    return lines.join('');
  }

  const item = items[TARGET_OFFSET[target]];
  if (!item) throw new Error('daily item not found');
  return dayLine(TARGET_LABEL[target], item, kind);
}

export class WeatherService {
  /** 地点 → 经纬度/城市名 的内存缓存，避免每次语音提问重复调用 GeoAPI。 */
  private geoCache = new Map<string, { lat: string; lon: string; cityName: string }>();

  /**
   * 持久化坐标缓存（重启 / 会话重建后仍命中，避免冷启动再打一次 GeoAPI）。
   * null 表示尚未从 storage 加载；首次解析前惰性加载。
   */
  private geoPersisted: GeoPersistedMap | null = null;

  constructor(
    private config: ConfigManager,
    private playback: PlaybackCoordinator,
    private speech: SpeechService,
  ) {}

  /** 安全取 storage 桥接；测试桩 / 旧宿主未注入时返回 null，持久化层静默降级为纯内存。 */
  private storage(): { get(k: string): Promise<unknown>; set(k: string, v: string): Promise<void> } | null {
    const s = (globalThis as { songloft?: { storage?: unknown } }).songloft?.storage as Record<string, unknown> | undefined;
    return s && typeof s.get === 'function' && typeof s.set === 'function'
      ? s as { get(k: string): Promise<unknown>; set(k: string, v: string): Promise<void> }
      : null;
  }

  /** 惰性加载持久化坐标表；storage 缺失 / 数据损坏时返回空表。 */
  private async loadPersistedGeo(): Promise<GeoPersistedMap> {
    if (this.geoPersisted !== null) return this.geoPersisted;
    const store = this.storage();
    this.geoPersisted = {};
    if (!store) return this.geoPersisted;
    try {
      const raw = await store.get(STORAGE_KEY_GEO);
      if (typeof raw === 'string' && raw) {
        const parsed = JSON.parse(raw) as GeoPersistedMap;
        if (parsed && typeof parsed === 'object') this.geoPersisted = parsed;
      }
    } catch {
      this.geoPersisted = {};
    }
    return this.geoPersisted;
  }

  /** 把一条解析结果写回持久化表（异步落盘，失败静默，不阻塞语音时序）。 */
  private persistGeoEntry(key: string, entry: GeoCacheEntry): void {
    const store = this.storage();
    if (!store) return;
    void this.loadPersistedGeo()
      .then((map) => {
        map[key] = entry;
        return store.set(STORAGE_KEY_GEO, JSON.stringify(map));
      })
      .catch(() => {});
  }

  /** 是否为天气查询（纯规则匹配，不读配置）。 */
  matches(text: string): boolean {
    return WEATHER_PATTERN.test(text || '');
  }

  /**
   * 处理天气查询。
   * @returns true 表示已由天气服务完成播报（或已接管）；false 表示未启用 / 未配置 /
   *          无法接管，应交由后续分流（音乐匹配或 AI 兜底）。
   */
  async handle(
    account: string,
    device: string,
    text: string,
    current: () => boolean,
  ): Promise<boolean> {
    let cfg: WeatherConfig;
    const configStartedAt = Date.now();
    try {
      cfg = (await this.config.getConfig()).weather;
    } catch (error) {
      songloft.log.warn(`[Weather] config_failed=${String(error)}`);
      return false;
    }
    songloft.log.info(`[Weather] config_ms=${Date.now() - configStartedAt}`);
    if (!cfg.enabled) return false;
    // 至少需要一种认证凭据；未配置时不接管，交回 AI/原生流程。
    if (!cfg.token.trim() && !cfg.api_key.trim()) {
      songloft.log.warn('[Weather] enabled but no credential configured, skip');
      return false;
    }
    if (!this.matches(text)) return false;

    // 先预留凭证并打断当前原生回答：打断指令在查询窗口开始时就发出，避免原回答
    // 已播完、晚到的 stop 来不及生效。查询失败 / 版本失效时再释放凭证、不恢复音乐。
    let token: InteractionToken;
    const prepareStartedAt = Date.now();
    try {
      token = this.playback.token(`weather:${Date.now()}`, account, device);
      await this.playback.prepare(token);
      songloft.log.info(`[WeatherResume] prepare_done_ms=${Date.now() - prepareStartedAt}`);
    } catch (error) {
      songloft.log.warn(`[Weather] prepare_failed=${String(error)}`);
      return false;
    }

    // 再查和风；失败或被更新消息作废时回滚凭证。
    let reply: string;
    const queryStartedAt = Date.now();
    try {
      const airTarget = classifyAir(text);
      if (airTarget) {
        reply =
          airTarget === 'now'
            ? await this.buildAirNowReply(cfg, text)
            : await this.buildAirDailyReply(cfg, airTarget, text);
      } else if (isMinuteQuery(text)) {
        reply = await this.buildMinuteReply(cfg, text);
      } else {
        const target = classifyForecast(text);
        reply = target
          ? await this.buildForecastReply(cfg, target, text)
          : await this.buildNowReply(cfg, text);
      }
    } catch (error) {
      songloft.log.warn(`[Weather] query_failed=${String(error)}`);
      await this.safeFinish(token, false);
      return false;
    }
    songloft.log.info(`[WeatherResume] query_done_ms=${Date.now() - queryStartedAt}`);
    if (!current()) {
      await this.safeFinish(token, false);
      return false;
    }

    // 与 AI 对话同一套播报闭环：分段 TTS → 恢复音乐。
    const speakStartedAt = Date.now();
    let speakResult: SpeechResult = 'unknown';
    try {
      speakResult = await this.speech.speak(reply, token, current);
    } catch (error) {
      songloft.log.warn(`[Weather] speak_failed=${String(error)}`);
    } finally {
      songloft.log.info(`[WeatherResume] speak_done_ms=${Date.now() - speakStartedAt} result=${speakResult}`);
      const finishStartedAt = Date.now();
      await this.safeFinish(token, true);
      songloft.log.info(`[WeatherResume] finish_done_ms=${Date.now() - finishStartedAt} total_ms=${Date.now() - prepareStartedAt}`);
    }
    return true;
  }

  /** 释放交互凭证；finish 自身抛错时只告警，避免打断闭环被异常卡住。 */
  private async safeFinish(token: InteractionToken, restore: boolean): Promise<void> {
    try {
      await this.playback.finish(token, restore);
    } catch (error) {
      songloft.log.warn(`[Weather] finish_failed=${String(error)}`);
    }
  }

  /**
   * 启动后台预热：空闲期预解析默认城市坐标并填充缓存，把冷启动的 GeoAPI 往返 / 建连
   * 成本从首条语音前移到启动阶段。未启用 / 无凭据 / 解析失败均静默，不影响主流程。
   */
  async prewarm(): Promise<void> {
    try {
      const cfg = (await this.config.getConfig()).weather;
      if (!cfg.enabled) return;
      if (!cfg.token.trim() && !cfg.api_key.trim()) return;
      await this.resolveCoords(cfg);
      songloft.log.info('[Weather] prewarm done');
    } catch (error) {
      songloft.log.warn(`[Weather] prewarm_failed=${String(error)}`);
    }
  }

  /** 构造和风请求的 Host 与鉴权请求头。 */
  private requestContext(cfg: WeatherConfig): { host: string; headers: Record<string, string> } {
    let host = cfg.api_host.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(host)) host = 'https://' + host;

    const headers: Record<string, string> = {};
    if (cfg.token.trim()) {
      // JWT 凭据：Authorization: Bearer <JWT>
      headers['Authorization'] = `Bearer ${cfg.token.trim()}`;
    } else if (cfg.api_key.trim()) {
      // API KEY 凭据：X-QW-Api-Key 请求头（新版控制台 / 专属域名）
      headers['X-QW-Api-Key'] = cfg.api_key.trim();
    }
    return { host, headers };
  }

  /** 单次天气请求超时（毫秒），取自配置 timeout（秒）。 */
  private timeoutMs(cfg: WeatherConfig): number {
    return Math.max(3, Math.min(30, cfg.timeout || 8)) * 1000;
  }

  /** 调 GeoAPI 解析地点（城市名 / LocationID），返回经纬度与城市名。 */
  private async lookupGeo(cfg: WeatherConfig, query: string): Promise<GeoLocation> {
    const { host, headers } = this.requestContext(cfg);
    const lang = encodeURIComponent(cfg.lang || 'zh');
    const url = `${host}/geo/v2/city/lookup?location=${encodeURIComponent(query)}&range=cn&lang=${lang}`;
    const started = Date.now();
    const data = await fetchJSON<GeoResponse>(url, { headers, timeoutMs: this.timeoutMs(cfg) });
    songloft.log.info(`[Weather] geo_ms=${Date.now() - started} city=${query}`);
    if (data.code !== '200' || !data.location || !data.location.length) {
      throw new Error(`geo code=${data.code || 'unknown'}`);
    }
    return data.location[0];
  }

  /**
   * 把配置里的地点解析为 v1 所需的经纬度（纬度,经度）与城市名。
   * 坐标按旧约定「经度,纬度」输入，此处翻转成纬度,经度；ID / 城市名经 GeoAPI 取坐标。
   */
  private async resolveCoords(cfg: WeatherConfig): Promise<{ lat: string; lon: string; cityName: string }> {
    const raw = cfg.location.trim();
    if (!raw) throw new Error('empty location');
    const kind = locationKind(raw);

    if (kind === 'coords') {
      const [lng, lat] = raw.split(',').map((s) => s.trim());
      return { lat, lon: lng, cityName: '' };
    }

    const cacheKey = raw.toLowerCase();
    const cached = this.geoCache.get(cacheKey);
    if (cached) return cached;

    // 内存未命中：先查持久化表（重启后免打 GeoAPI），命中回填内存。
    const persisted = await this.loadPersistedGeo();
    const persistedHit = persisted[cacheKey];
    if (persistedHit && persistedHit.lat && persistedHit.lon) {
      const resolved = { lat: persistedHit.lat, lon: persistedHit.lon, cityName: persistedHit.cityName };
      this.geoCache.set(cacheKey, resolved);
      return resolved;
    }

    const hit = await this.lookupGeo(cfg, raw);
    if (!hit.lat || !hit.lon) throw new Error('geo missing coordinates');
    const resolved = { lat: hit.lat, lon: hit.lon, cityName: hit.name || '' };
    this.geoCache.set(cacheKey, resolved);
    this.persistGeoEntry(cacheKey, { ...resolved, savedAt: Date.now() });
    return resolved;
  }

  /**
   * 从语音问句里提取城市候选并经 GeoAPI 识别；问句未提到地点（剥离后为空）
   * 或识别不到（400 No Such Location / 空结果）返回 null，交由配置默认城市兜底。
   */
  private async lookupCityByText(
    cfg: WeatherConfig,
    text: string,
  ): Promise<GeoLocation | null> {
    const query = extractLocationQuery(text);
    if (!query) return null;
    try {
      return await this.lookupGeo(cfg, query);
    } catch {
      return null;
    }
  }

  /**
   * 解析本次提问的实际地点：问句里提到城市就查该城市，未提到则回退配置默认城市。
   * 返回 v1 路径所需的纬度、经度，cityName 用于播报前缀（默认城市为空）。
   */
  private async resolveRequestLocation(
    cfg: WeatherConfig,
    text: string,
  ): Promise<{ lat: string; lon: string; cityName: string }> {
    const city = await this.lookupCityByText(cfg, text);
    if (city && city.lat && city.lon) {
      return { lat: city.lat, lon: city.lon, cityName: city.name || '' };
    }
    return this.resolveCoords(cfg);
  }

  /** 调用和风 v1 实况接口并拼装播报文案。 */
  private async buildNowReply(cfg: WeatherConfig, text: string): Promise<string> {
    const { host, headers } = this.requestContext(cfg);
    const { lat, lon, cityName } = await this.resolveRequestLocation(cfg, text);
    const lang = encodeURIComponent(cfg.lang || 'zh');
    const url = `${host}/weather/v1/current/${lat}/${lon}?lang=${lang}`;

    const apiStarted = Date.now();
    const n = await fetchJSON<V1Current>(url, { headers, timeoutMs: this.timeoutMs(cfg) });
    const apiMs = Date.now() - apiStarted;
    const parts: string[] = [];
    if (n.condition?.text) parts.push(`现在${n.condition.text}`);
    if (n.temperature?.value !== undefined) parts.push(`气温${roundTemp(n.temperature.value)}摄氏度`);
    if (n.feelsLike?.value !== undefined) parts.push(`体感${roundTemp(n.feelsLike.value)}度`);
    const windCn = COMPASS_CN[n.wind?.direction?.compass || ''] || '';
    if (windCn && n.wind?.scale !== undefined) parts.push(`${windCn}${n.wind.scale}级风`);
    if (typeof n.humidity === 'number') parts.push(`相对湿度${Math.round(n.humidity * 100)}%`);
    if (!parts.length) throw new Error('empty weather payload');

    const reply = parts.join('，') + '。';
    const spoken = cityName ? `${cityName}，${reply}` : reply;
    songloft.log.info(`[Weather] endpoint=current city=${cityName || '默认'} api=${apiMs} reply=${spoken}`);
    return spoken;
  }

  /** 调用和风 v1 每日预报接口并拼装播报文案。 */
  private async buildForecastReply(
    cfg: WeatherConfig,
    target: ForecastTarget,
    rawText: string,
  ): Promise<string> {
    const { host, headers } = this.requestContext(cfg);
    const { lat, lon, cityName } = await this.resolveRequestLocation(cfg, rawText);
    const lang = encodeURIComponent(cfg.lang || 'zh');
    const url = `${host}/weather/v1/daily/${lat}/${lon}?days=3&lang=${lang}`;

    const apiStarted = Date.now();
    const data = await fetchJSON<V1Daily>(url, { headers, timeoutMs: this.timeoutMs(cfg) });
    const apiMs = Date.now() - apiStarted;
    if (!data.days || !data.days.length) throw new Error('empty daily payload');
    const reply = buildDailyReply(data.days, target, rawText);
    const spoken = cityName ? `${cityName}，${reply}` : reply;
    songloft.log.info(`[Weather] endpoint=daily target=${target} city=${cityName || '默认'} api=${apiMs} reply=${spoken}`);
    return spoken;
  }

  /** 调用和风 v1 实时空气质量接口并拼装播报文案。 */
  private async buildAirNowReply(cfg: WeatherConfig, text: string): Promise<string> {
    const { host, headers } = this.requestContext(cfg);
    const { lat, lon, cityName } = await this.resolveRequestLocation(cfg, text);
    const lang = encodeURIComponent(cfg.lang || 'zh');
    const url = `${host}/airquality/v1/current/${lat}/${lon}?lang=${lang}`;

    const apiStarted = Date.now();
    const n = await fetchJSON<V1AirCurrent>(url, { headers, timeoutMs: this.timeoutMs(cfg) });
    const apiMs = Date.now() - apiStarted;
    const idx = pickAirIndex(n.indexes);
    if (!idx) throw new Error('empty air payload');

    const aqi = idx.aqiDisplay ? `AQI ${idx.aqiDisplay}` : '';
    const poll = idx.primaryPollutant?.name ? `首要污染物${idx.primaryPollutant.name}` : '';
    const head = idx.category ? `现在空气质量${idx.category}` : '现在空气质量';
    const mid = [aqi, poll].filter(Boolean).join('，');
    const reply = mid ? `${head}，${mid}。` : `${head}。`;
    const spoken = cityName ? `${cityName}，${reply}` : reply;
    songloft.log.info(`[Weather] endpoint=airCurrent city=${cityName || '默认'} api=${apiMs} reply=${spoken}`);
    return spoken;
  }

  /** 调用和风 v1 空气质量每日预报接口并拼装播报文案。 */
  private async buildAirDailyReply(
    cfg: WeatherConfig,
    target: AirTarget,
    rawText: string,
  ): Promise<string> {
    const { host, headers } = this.requestContext(cfg);
    const { lat, lon, cityName } = await this.resolveRequestLocation(cfg, rawText);
    const lang = encodeURIComponent(cfg.lang || 'zh');
    const url = `${host}/airquality/v1/daily/${lat}/${lon}?lang=${lang}`;

    const apiStarted = Date.now();
    const data = await fetchJSON<V1AirDaily>(url, { headers, timeoutMs: this.timeoutMs(cfg) });
    const apiMs = Date.now() - apiStarted;
    if (!data.days || !data.days.length) throw new Error('empty air daily payload');

    let reply: string;
    if (target === 'multi') {
      reply = data.days
        .slice(0, MULTI_LABELS.length)
        .map((d, i) => airLine(MULTI_LABELS[i] ?? `第${i + 1}天`, d))
        .join('');
    } else {
      const off = TARGET_OFFSET[target as SingleTarget];
      const item = data.days[off];
      if (!item) throw new Error('air daily item not found');
      reply = airLine(TARGET_LABEL[target as SingleTarget], item);
    }
    const spoken = cityName ? `${cityName}，${reply}` : reply;
    songloft.log.info(`[Weather] endpoint=airDaily target=${target} city=${cityName || '默认'} api=${apiMs} reply=${spoken}`);
    return spoken;
  }

  /** 调用和风 v7 分钟级降水（临近预报）接口并拼装播报文案。 */
  private async buildMinuteReply(cfg: WeatherConfig, text: string): Promise<string> {
    const { host, headers } = this.requestContext(cfg);
    const { lat, lon, cityName } = await this.resolveRequestLocation(cfg, text);
    const lang = encodeURIComponent(cfg.lang || 'zh');
    // v7 分钟级降水：location 为「经度,纬度」query 参数；鉴权复用现有凭据。
    const loc = encodeURIComponent(`${lon},${lat}`);
    const url = `${host}/v7/minutely/5m?location=${loc}&lang=${lang}`;

    const apiStarted = Date.now();
    const data = await fetchJSON<V7Minutely>(url, { headers, timeoutMs: this.timeoutMs(cfg) });
    const apiMs = Date.now() - apiStarted;
    if (data.code && data.code !== '200') throw new Error(`minutely code=${data.code}`);

    let reply = data.summary || '';
    if (!reply) {
      const first = (data.minutely || []).find((m) => Number(m.precip) > 0);
      reply = first
        ? `${first.fxTime}前后有${first.type === 'snow' ? '雪' : '雨'}`
        : '未来两小时无降水。';
    }
    const spoken = cityName ? `${cityName}，${reply}` : reply;
    songloft.log.info(`[Weather] endpoint=minute city=${cityName || '默认'} api=${apiMs} reply=${spoken}`);
    return spoken;
  }
}
