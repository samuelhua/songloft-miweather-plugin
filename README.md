# Songloft 智能音箱（MIoT）· 和风天气语音播报改造版

> 基于官方 [songloft-org/songloft-plugin-miot](https://github.com/songloft-org/songloft-plugin-miot) 插件改造，在保留原 MIoT 音箱投放、播放控制、设备分组、定时任务等能力的基础上，**在插件内集成和风天气（QWeather）语音查询**。

## 这是什么

对小爱 / MIoT 智能音箱说天气、温度、下雨、风力、空气质量等问题时，插件直接调用和风天气的实况 / 预报 / 空气质量 / 临近降水接口取结构化数据并 TTS 播报，不再依赖大模型联网搜索，避免天气幻觉（例如把实况 2~7℃ 说成 11~19℃）。播报闭环复用插件原有链路：预留交互凭证 → 打断当前回答 → 分段 TTS → 恢复音乐。

- **实况**：和风 v1 `/weather/v1/current/{纬度}/{经度}`，播报温度、体感温度、风向风力、湿度。
- **预报**：和风 v1 `/weather/v1/daily/{纬度}/{经度}?days=3`，按问句识别今日 / 明天 / 后天 / 未来几天；「明天有雨吗 / 会下雪吗」结合降水类型与现象文本判断；「什么时候下雨 / 哪天下雪」扫预报找首个雨 / 雪日。
- **空气质量**：和风 v1 `/airquality/v1/current/{...}`（实况，AQI / 等级 / 首要污染物）与 `/airquality/v1/daily/{...}`（未来 3 天每日 AQI / 等级）。
- **临近降水**：和风 v7 `/v7/minutely/5m`（分钟级临近预报，仅中国地区，覆盖未来约两小时），播报接口返回的降水概况。
- **地点**：支持城市名（经 GeoAPI 解析为经纬度）、LocationID 或「经度,纬度」；默认上海，可在设置页改。问句里提到城市就查该城市，没提到则查默认城市，播报开头带命中的城市名。

## 截图

天气设置入口：插件主页 → 设置 → 天气。

![天气设置入口](assets/weather-settings-entry.png)

## 安装

1. 在 [Releases](../../releases) 页面下载最新的 `.jsplugin.zip`（文件名形如 `miot-weather-<版本>.jsplugin.zip`）。
2. 登录你的 Songloft 后台，进入插件 / 智能音箱管理页，找到「上传本地插件包」入口上传。
3. 上传后进入设置页新出现的「天气」分类，填写和风凭据并保存，打开「启用语音天气」。

> 本插件使用独立 entryPath `miot-weather`，与官方 `miot` 插件并存、互不覆盖；本插件自身的检查更新走自己的 Release（`updateUrl` 指向本仓库 raw `plugin.json`），不会被官方 miot 的更新替换。

## 申请和风天气 Key

1. 打开和风天气开发者站 <https://dev.qweather.com/>，注册并登录控制台。
2. 创建项目 / 应用，获取凭据（二选一）：
   - **API KEY**：新版控制台「项目 → 凭据 → 创建凭据」选 API KEY，请求头 `X-QW-Api-Key: <KEY>`；
   - **Token（Bearer / JWT）**：请求头 `Authorization: Bearer <token>`。
   - **API Host**：专属域名形如 `https://xxx.qweatherapi.com`；开发版公共域名 `https://devapi.qweather.com`。
3. 在天气设置页填入 API Host、凭据（API KEY 或 Token）、查询地点，打开「启用语音天气」并保存。

## 天气语音示例

对音箱说：

- 「今天天气怎么样？」「现在多少度？」「下不下雨？」「风力多大？」
- 「明天天气如何？」（预报）「明天有雨吗？」「什么时候下雨？」「接下来几天天气预报？」
- 「今天空气质量怎么样？」「明天空气好不好？」
- 「马上会不会下雨？」「一会儿下雪吗？」（临近两小时降水）

实况播报形如：「这里现在多云，气温 5 摄氏度，体感 3 度，东北风 3 级风，相对湿度 70%。」

## 从源码构建复现

环境要求：Node ≥ 22.14（本包在 Node 22.23.4 构建）。

```bash
# 后端依赖
npm install
# 前端依赖
cd frontend && npm install && cd ..

# 类型检查 / 测试
npx tsc --noEmit
node --experimental-strip-types --test tests/*.test.mjs
cd frontend && npx tsc --noEmit && node --test tests/*.test.mjs && cd ..

# 打包 + 校验
npm run build
npm run validate
# 产物：dist/miot-weather.jsplugin.zip
```

## 已知限制与待验证

- **真机播报待验收**：本包在云端完成类型检查、后端 / 前端测试与 `songloft-plugin build/validate`；音箱实际发声、播报结束后音乐恢复需真机验收。
- **公网出站限制**：插件需能访问和风域名；若后台配置了网络白名单，需放行 `*.qweather.com`、`*.qweatherapi.com`。
- **触发词前缀**：带 AI 触发词（如「小爱同学，天气怎么样」）的问句按既有分流先走 AI 对话；不带触发词的天气问句走天气模块。
- **和风数据延迟**：实况为近实时，存在 5~20 分钟延迟。
- **地点**：只支持单一固定默认地点；城市名只解析到城市 / 区县级别，不支持街道门牌；重名城市取 GeoAPI 排名第一的结果；城市名解析结果在内存缓存，进程重启后重新查询。
- **预报覆盖范围**：接 v1 免费 3 天预报（今 / 明 / 后天）；问「大后天」「一周后」等超出范围的日期会落到兜底流程。v1 路径只接受经纬度（纬度在前、经度在后），城市名 / ID 先经 GeoAPI 解析为 lat/lon。
- **分钟降水仅 v7 且仅限中国**：临近预报走 `/v7/minutely/5m`，只覆盖中国地区、未来约两小时；该 v7 端点随 v7 体系计划 2027-06-01 停服，届时若和风未发布 v1 分钟降水端点，临近降水播报将失效，需重新接入。
- **空气质量覆盖**：v1 空气质量支持中国、美国及亚洲、欧洲部分地区，部分国家 / 地区可能无数据；播报优先取本地 AQI（非通用 QAQI），无有效指数时答「暂无空气质量数据」。
- 配置项里的「超时（秒）」目前仅保存，请求超时由宿主 fetch 控制，暂未按该字段强制中断。

## 改造改动清单

后端（QuickJS，`src/`）：

| 文件 | 改动 |
|---|---|
| `src/weather/service.ts` | 新增：天气口令识别、v1 实况 / 3 天预报、地点城市名与问句城市名经 GeoAPI 解析、预报意图分类与文案拼装、TTS 播报闭环 |
| `src/types.ts` | 新增 `WeatherConfig` 接口，`PluginConfig` 增加 `weather` 字段 |
| `src/config/manager.ts` | 天气配置默认值、读取归一化（补齐残缺字段） |
| `src/handlers/config.ts` | GET `/config` 透出 weather；POST `/config` 白名单合并天气字段 |
| `src/voicecmd/dispatcher.ts` | 音乐未命中后优先判天气；避免拦截《天气之子》这类点歌 |
| `src/main.ts` | 装配 `WeatherService`，与 AI 对话共用同一个 `SpeechService` |

前端（Lynx，`frontend/src/`）：

| 文件 | 改动 |
|---|---|
| `frontend/src/views/settings/WeatherSettings.tsx` | 新增：天气配置分区（开关、Host、Token、API KEY、地点） |
| `frontend/src/App.tsx` | 设置导航新增「天气」分类入口 |
| `frontend/src/types.ts` / `store.ts` | 前端天气配置类型、默认值与读取归一化 |

其余 MIoT 投放、播放、设备分组、定时任务、外部搜索源等能力沿用上游插件。

## 商标声明

> ™️ 本插件中提到的 "MIoT"、"MiHome"、"小爱同学" 等协议 / 产品名称均归各自商标权人所有，相关名称的出现仅出于互操作和指示性合理使用目的。本插件**未获得任何商标持有人的授权或背书**，与上述商标持有人**无任何关联**。

## 免责声明

- 本项目仅供个人学习研究技术使用，严禁任何形式的商业用途，不得使用本代码进行任何形式的牟利 / 贩卖 / 传播。
- 本项目不附带任何第三方设备协议实现或账号体系；与第三方设备通信所产生的数据、账号凭据均由使用者自行提供与管理，对于这些数据本项目不拥有所有权。
- 本项目完全免费，仅供个人私下范围研究交流学习技术使用；对于使用者在违反当地法律法规情况下使用本项目所造成的任何违法违规行为，由使用者自行承担。
- 若你使用了本项目，即代表你接受以上声明。

## License

上游代码以 [Apache-2.0](LICENSE) 协议发布。本改造版同样沿用 Apache-2.0。

- 上游作者：hanxi / Songloft Team（见上游仓库）。
- 天气模块：社区改造，在原插件基础上叠加，未更改上游原有授权条款。
