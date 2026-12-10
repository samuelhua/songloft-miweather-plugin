import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const ts = require('typescript');
// 宿主注入的全局日志与 storage 桥接；单测环境提供内存空桩，避免访问抛 ReferenceError。
const storageMap = new Map();
globalThis.songloft = {
  log: { info() {}, warn() {}, error() {} },
  storage: {
    get: async (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    set: async (k, v) => { storageMap.set(k, v); },
  },
};
const source = readFileSync(new URL('../src/weather/service.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
});
const module = { exports: {} };
const geoPayload = {
  code: '200',
  location: [{ id: '101190507', name: '启东', lat: '31.81', lon: '121.66' }],
};
let geoBehavior = 'hit';
// 各端点桩返回，用例可覆盖替换。
const stub = {
  airCurrent: {
    indexes: [{ code: 'cn-mee', aqiDisplay: '74', category: '良', primaryPollutant: { name: 'PM 2.5' } }],
  },
  airDaily: {
    days: [
      { indexes: [{ code: 'cn-mee', aqiDisplay: '46', category: '优', primaryPollutant: null }] },
      { indexes: [{ code: 'cn-mee', aqiDisplay: '49', category: '优', primaryPollutant: null }] },
      { indexes: [{ code: 'cn-mee', aqiDisplay: '58', category: '良', primaryPollutant: null }] },
    ],
  },
  minute: { code: '200', summary: '未来两小时无降水' },
};
let geoCalls = 0;
const httpStub = {
  fetchJSON: async (url) => {
    if (url.includes('city/lookup')) {
      geoCalls++;
      if (geoBehavior === 'miss') throw new Error('HTTP 400: No Such Location');
      return geoPayload;
    }
    if (url.includes('/airquality/v1/current')) return stub.airCurrent;
    if (url.includes('/airquality/v1/daily')) return stub.airDaily;
    if (url.includes('/v7/minutely/5m')) return stub.minute;
    return {};
  },
};
new Function('require', 'exports', outputText)(name => {
  assert.equal(name, '../utils/http');
  return httpStub;
}, module.exports);

const {
  classifyForecast,
  buildDailyReply,
  WeatherService,
  locationKind,
  classifyAir,
  isMinuteQuery,
  extractLocationQuery,
} = module.exports;

const SAMPLE_CFG = {
  location: '上海',
  api_host: 'https://devapi.qweather.com',
  api_key: 'k',
  token: '',
  lang: 'zh',
};

// 构造一条 v1 预报日；over 覆盖顶层字段（如 daytime / temperatureMin）。
const DAY = (offset, over = {}) => ({
  forecastStartTime: '',
  temperatureMax: { value: 10 },
  temperatureMin: { value: 1 },
  daytime: {
    condition: { text: '多云' },
    wind: { direction: { compass: 'nw' }, scale: 5 },
    precipitation: { type: 'none' },
  },
  nighttime: { condition: { text: '多云' }, precipitation: { type: 'none' } },
  ...over,
});

const RAIN_DAY = (text) => ({
  daytime: { condition: { text }, wind: { direction: { compass: 'nw' }, scale: 5 }, precipitation: { type: 'rain' } },
  nighttime: { condition: { text }, precipitation: { type: 'rain' } },
});

test('classifyForecast: 无时间词判为实况', () => {
  assert.equal(classifyForecast('现在几度'), null);
  assert.equal(classifyForecast('今天天气如何'), 'today');
});

test('classifyForecast: 识别明日 / 后天 / 今日时段 / 多日', () => {
  assert.equal(classifyForecast('明天有雨吗'), 'tomorrow');
  assert.equal(classifyForecast('后天天气怎么样'), 'dayAfter');
  assert.equal(classifyForecast('今天下午有雨吗'), 'today');
  assert.equal(classifyForecast('今晚下雪吗'), 'today');
  assert.equal(classifyForecast('接下来几天的天气预报'), 'multi');
  assert.equal(classifyForecast('未来一周天气'), 'multi');
});

test('classifyForecast: 何时下雨/雪归为 rainWhen', () => {
  assert.equal(classifyForecast('什么时候下雨'), 'rainWhen');
  assert.equal(classifyForecast('什么时候会下雨啊'), 'rainWhen');
  assert.equal(classifyForecast('接下来什么时候下雨啊'), 'rainWhen');
  assert.equal(classifyForecast('最近哪天下雪啊'), 'rainWhen');
  assert.equal(classifyForecast('明天有雨吗'), 'tomorrow');
  assert.equal(classifyForecast('今天会下雪吗'), 'today');
});

test('buildDailyReply: 明日单日预报文案', () => {
  const rain = RAIN_DAY('小雨');
  const items = [DAY(0), DAY(1, { temperatureMin: { value: 5 }, ...rain }), DAY(2)];
  const reply = buildDailyReply(items, 'tomorrow', '明天天气如何');
  assert.match(reply, /^明天，小雨，气温5到10摄氏度，西北风5级风。$/);
});

test('buildDailyReply: 问下雨且当日有雨', () => {
  const items = [DAY(0), DAY(1, RAIN_DAY('小雨')), DAY(2)];
  const reply = buildDailyReply(items, 'tomorrow', '明天有雨吗');
  assert.match(reply, /^明天有小雨，气温1到10摄氏度，西北风5级风。$/);
});

test('buildDailyReply: 问下雨但当日无雨', () => {
  const items = [DAY(0), DAY(1), DAY(2)];
  const reply = buildDailyReply(items, 'tomorrow', '明天有雨吗');
  assert.match(reply, /^明天没有雨，多云，气温1到10摄氏度。$/);
});

test('buildDailyReply: 问下雪且当日有雪', () => {
  const snowDay = {
    daytime: { condition: { text: '小雪' }, wind: { direction: { compass: 'nw' }, scale: 5 }, precipitation: { type: 'snow' } },
    nighttime: { condition: { text: '小雪' }, precipitation: { type: 'snow' } },
  };
  const items = [DAY(0), DAY(1, snowDay), DAY(2)];
  const reply = buildDailyReply(items, 'tomorrow', '明天会下雪吗');
  assert.match(reply, /^明天有小雪，气温1到10摄氏度，西北风5级风。$/);
});

test('buildDailyReply: 多日逐日播报', () => {
  const items = [DAY(0), DAY(1, RAIN_DAY('小雨')), DAY(2, { daytime: { condition: { text: '阴' }, wind: { direction: { compass: 'nw' }, scale: 5 }, precipitation: { type: 'none' } }, nighttime: { condition: { text: '阴' }, precipitation: { type: 'none' } } })];
  const reply = buildDailyReply(items, 'multi', '接下来几天天气');
  assert.match(reply, /今天，多云，/);
  assert.match(reply, /明天，小雨，/);
  assert.match(reply, /后天，阴，/);
});

test('buildDailyReply: 何时下雨，找到首个雨日', () => {
  const items = [DAY(0), DAY(1, RAIN_DAY('小雨')), DAY(2)];
  const reply = buildDailyReply(items, 'rainWhen', '什么时候下雨');
  assert.match(reply, /^明天有小雨，气温1到10摄氏度。$/);
});

test('buildDailyReply: 何时下雨，预报期内无雨', () => {
  const items = [DAY(0), DAY(1), DAY(2)];
  const reply = buildDailyReply(items, 'rainWhen', '什么时候下雨');
  assert.equal(reply, '未来三天都没有雨。');
});

test('buildDailyReply: 何时下雨，昼夜不一致时取夜间降水现象，不报「有阴」', () => {
  const dayAfter = {
    temperatureMax: { value: 11 },
    temperatureMin: { value: 5 },
    daytime: { condition: { text: '阴' }, wind: { direction: { compass: 'nw' }, scale: 5 }, precipitation: { type: 'none' } },
    nighttime: { condition: { text: '小雨' }, precipitation: { type: 'rain' } },
  };
  const items = [DAY(0), DAY(1), dayAfter];
  const reply = buildDailyReply(items, 'rainWhen', '最近哪天有雨啊');
  assert.match(reply, /^后天有小雨，气温5到11摄氏度。$/);
});

test('buildDailyReply: 何时下雪，预报期内无雪', () => {
  const items = [DAY(0), DAY(1), DAY(2)];
  const reply = buildDailyReply(items, 'rainWhen', '什么时候下雪');
  assert.equal(reply, '未来三天都没有雪。');
});

test('matches: 口语词摄氏度 / 有雨 / 风级可命中', () => {
  const svc = Object.create(WeatherService.prototype);
  assert.equal(svc.matches('今天几摄氏度啊'), true);
  assert.equal(svc.matches('今天有雨吗'), true);
  assert.equal(svc.matches('三级风大不大'), true);
  assert.equal(svc.matches('播放一首歌曲'), false);
});

test('buildDailyReply: 空数据抛错', () => {
  assert.throws(() => buildDailyReply([], 'tomorrow', '明天天气'));
});

test('locationKind: 识别 ID / 经纬度 / 城市名', () => {
  assert.equal(locationKind('101190507'), 'id');
  assert.equal(locationKind('121.66,31.80'), 'coords');
  assert.equal(locationKind('121.66, 31.80'), 'coords');
  assert.equal(locationKind('启东'), 'geo');
});

test('resolveCoords: 城市名经 GeoAPI 解析为经纬度并缓存', async () => {
  const svc = new WeatherService({}, {}, {});
  const r1 = await svc.resolveCoords(SAMPLE_CFG);
  assert.deepEqual(r1, { lat: '31.81', lon: '121.66', cityName: '启东' });
  const r2 = await svc.resolveCoords(SAMPLE_CFG);
  assert.deepEqual(r2, r1);
});

test('resolveCoords: 经纬度按旧约定翻转成纬度,经度', async () => {
  const svc = new WeatherService({}, {}, {});
  const r = await svc.resolveCoords({ ...SAMPLE_CFG, location: '121.66, 31.80' });
  assert.deepEqual(r, { lat: '31.80', lon: '121.66', cityName: '' });
});

test('resolveCoords: 重启后从持久化缓存命中，不再调 GeoAPI', async () => {
  storageMap.clear();
  geoCalls = 0;
  const svc1 = new WeatherService({}, {}, {});
  const r1 = await svc1.resolveCoords(SAMPLE_CFG);
  assert.equal(geoCalls, 1, '首次解析调用一次 GeoAPI');
  // 模拟进程重启 / 会话重建：新实例内存为空，应从持久化表回填。
  const svc2 = new WeatherService({}, {}, {});
  const r2 = await svc2.resolveCoords(SAMPLE_CFG);
  assert.deepEqual(r2, r1);
  assert.equal(geoCalls, 1, '持久化命中后未再次调用 GeoAPI');
});

test('prewarm: 未启用 / 无凭据时静默跳过，不调 GeoAPI', async () => {
  geoCalls = 0;
  const disabled = { ...SAMPLE_CFG, enabled: false, api_key: '', token: '' };
  const config = { getConfig: async () => ({ weather: disabled }) };
  const svc = new WeatherService(config, {}, {});
  await svc.prewarm();
  assert.equal(geoCalls, 0, '未启用未触发 GeoAPI');
});

test('extractLocationQuery: 剥离天气/时间/语气词，抽出城市候选', () => {
  assert.equal(extractLocationQuery('上海天气怎么样'), '上海');
  assert.equal(extractLocationQuery('北京天气怎么样'), '北京');
  assert.equal(extractLocationQuery('今天上海下雨吗'), '上海');
  // 问句未提到地点：剥离后为空，返回 null（走配置默认城市，不调 GeoAPI）
  assert.equal(extractLocationQuery('今天天气如何'), null);
  assert.equal(extractLocationQuery('明天下雨吗'), null);
  assert.equal(extractLocationQuery('现在几度'), null);
  // 「下不下 / 会不会」类助动词残留需剥净，不应误留「下不」等城市候选
  assert.equal(extractLocationQuery('未来三天下不下雨'), null);
  assert.equal(extractLocationQuery('未来几天会不会下雨'), null);
  // 空气问句不残留「质量」等意图词，未提到地点时返回 null
  assert.equal(extractLocationQuery('今天空气质量怎么样'), null);
  assert.equal(extractLocationQuery('空气质量怎么样'), null);
  assert.equal(extractLocationQuery('南通未来几天空气质量怎么样'), '南通');
});

test('lookupCityByText: 命中城市返回坐标；无地点问句不调 GeoAPI', async () => {
  const svc = new WeatherService({}, {}, {});
  geoBehavior = 'hit';
  const hit = await svc.lookupCityByText(SAMPLE_CFG, '上海天气怎么样');
  assert.deepEqual(hit, { id: '101190507', name: '启东', lat: '31.81', lon: '121.66' });
  // GeoAPI 处于 hit 状态仍返回 null，证明无地点问句根本没发起查询
  const noPlace = await svc.lookupCityByText(SAMPLE_CFG, '今天天气如何');
  assert.equal(noPlace, null);
  geoBehavior = 'miss';
  const miss = await svc.lookupCityByText(SAMPLE_CFG, '今天天气如何');
  assert.equal(miss, null);
  geoBehavior = 'hit';
});

test('resolveRequestLocation: 问句有城市查该城市，无城市回退默认', async () => {
  const svc = new WeatherService({}, {}, {});
  geoBehavior = 'hit';
  const byText = await svc.resolveRequestLocation(SAMPLE_CFG, '上海天气怎么样');
  assert.deepEqual(byText, { lat: '31.81', lon: '121.66', cityName: '启东' });
  geoBehavior = 'miss';
  const fallback = await svc.resolveRequestLocation(
    { ...SAMPLE_CFG, location: '121.66,31.80' },
    '今天天气如何',
  );
  assert.deepEqual(fallback, { lat: '31.80', lon: '121.66', cityName: '' });
  geoBehavior = 'hit';
});

test('classifyAir: 识别空气问句与时段', () => {
  assert.equal(classifyAir('空气质量怎么样'), 'now');
  assert.equal(classifyAir('空气好不好'), 'now');
  assert.equal(classifyAir('明天空气怎么样'), 'tomorrow');
  assert.equal(classifyAir('后天空气质量如何'), 'dayAfter');
  assert.equal(classifyAir('今天污染大吗'), 'today');
  assert.equal(classifyAir('未来几天空气怎么样'), 'multi');
  assert.equal(classifyAir('今天天气怎么样'), null);
});

test('isMinuteQuery: 临近降水命中，多日找雨不命中', () => {
  assert.equal(isMinuteQuery('马上会不会下雨'), true);
  assert.equal(isMinuteQuery('一会儿会不会下雪'), true);
  assert.equal(isMinuteQuery('雨什么时候停'), true);
  assert.equal(isMinuteQuery('什么时候下雨'), false);
  assert.equal(isMinuteQuery('明天会下雨吗'), false);
});

test('matches: 空气 / 污染 / AQI 可命中', () => {
  const svc = Object.create(WeatherService.prototype);
  assert.equal(svc.matches('今天空气质量怎么样'), true);
  assert.equal(svc.matches('空气会不会污染'), true);
  assert.equal(svc.matches('今天天气如何'), true);
});

test('buildAirNowReply: 实时空气质量文案', async () => {
  const svc = new WeatherService({}, {}, {});
  const reply = await svc.buildAirNowReply(SAMPLE_CFG, '空气质量怎么样');
  assert.equal(reply, '启东，现在空气质量良，AQI 74，首要污染物PM 2.5。');
});

test('buildAirDailyReply: 单日空气质量预报', async () => {
  const svc = new WeatherService({}, {}, {});
  const reply = await svc.buildAirDailyReply(SAMPLE_CFG, 'tomorrow', '明天空气怎么样');
  assert.equal(reply, '启东，明天空气质量优，AQI 49。');
});

test('buildAirDailyReply: 多日空气质量逐日播报', async () => {
  const svc = new WeatherService({}, {}, {});
  const reply = await svc.buildAirDailyReply(SAMPLE_CFG, 'multi', '未来几天空气');
  assert.match(reply, /今天空气质量优，AQI 46。/);
  assert.match(reply, /明天空气质量优，AQI 49。/);
  assert.match(reply, /后天空气质量良，AQI 58。/);
});

test('buildMinuteReply: 播报临近降水 summary', async () => {
  const svc = new WeatherService({}, {}, {});
  const reply = await svc.buildMinuteReply(SAMPLE_CFG, '马上会不会下雨');
  assert.equal(reply, '启东，未来两小时无降水');
});

// ===== handle 全流程：打断前置与失败回滚 =====

function makeHandleService() {
  const events = [];
  const cfg = { ...SAMPLE_CFG, enabled: true, timeout: 8 };
  const config = { getConfig: async () => ({ weather: cfg }) };
  const playback = {
    token(id, account, device) {
      return { id, account, device, active: true, members: [], order: 0, isCurrent: () => true };
    },
    async prepare() { events.push('prepare'); },
    async finish(_token, restore) { events.push(`finish:${restore}`); },
  };
  const speech = { async speak() { events.push('speak'); return 'completed'; } };
  const svc = new WeatherService(config, playback, speech);
  return { svc, events };
}

test('handle: 打断前置，prepare 先于天气查询，再播报与恢复', async () => {
  const { svc, events } = makeHandleService();
  const originalFetch = httpStub.fetchJSON;
  httpStub.fetchJSON = async (url) => {
    events.push('http');
    return originalFetch(url);
  };
  try {
    const ok = await svc.handle('acc', 'dev', '空气质量怎么样', () => true);
    assert.equal(ok, true);
    const prepareIdx = events.indexOf('prepare');
    const httpIdx = events.indexOf('http');
    const speakIdx = events.indexOf('speak');
    const finishIdx = events.indexOf('finish:true');
    assert.ok(prepareIdx >= 0, 'prepare 已执行');
    assert.ok(httpIdx > prepareIdx, '天气查询在打断之后发出');
    assert.ok(speakIdx > httpIdx, '播报在查询之后');
    assert.ok(finishIdx > speakIdx, '凭证在播报后释放');
  } finally {
    httpStub.fetchJSON = originalFetch;
  }
});

test('handle: 天气查询失败时释放凭证、不恢复音乐、不播报', async () => {
  const { svc, events } = makeHandleService();
  const originalFetch = httpStub.fetchJSON;
  httpStub.fetchJSON = async () => { throw new Error('HTTP 500'); };
  try {
    const ok = await svc.handle('acc', 'dev', '今天天气怎么样', () => true);
    assert.equal(ok, false);
    assert.ok(events.includes('finish:false'), '失败路径释放凭证且不恢复音乐');
    assert.ok(!events.includes('speak'), '未进入播报');
  } finally {
    httpStub.fetchJSON = originalFetch;
  }
});

test('handle: 未配置凭据时不接管', async () => {
  const cfg = { ...SAMPLE_CFG, enabled: true, api_key: '', token: '' };
  const config = { getConfig: async () => ({ weather: cfg }) };
  const svc = new WeatherService(config, {}, {});
  const ok = await svc.handle('acc', 'dev', '今天天气怎么样', () => true);
  assert.equal(ok, false);
});
