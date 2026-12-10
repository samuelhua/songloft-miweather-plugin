import {
  usePageState,
  NativeView,
} from '../../page-state';
import SectionCard from '../../ui/SectionCard.tsx';
import SettingRow from '../../ui/SettingRow.tsx';
import SlInput from '../../ui/SlInput.tsx';
import SlSwitch from '../../ui/SlSwitch.tsx';
import SlButton from '../../ui/SlButton.tsx';
import {
  messageOf,
  notify,
  saveConfig,
  state,
} from '../../store';

const pageState = {
  name: 'WeatherSettings',
  createState(input, {}) {
    function weather() {
      return state.config.weather;
    }

    async function persist(patch: Record<string, unknown>) {
      try {
        Object.assign(weather(), patch);
        await saveConfig({ weather: { ...weather() } });
        notify('天气设置已保存', 'success');
      } catch (error) {
        notify(messageOf(error), 'error');
      }
    }

    return { weather, persist };
  },
};

export default function WeatherSettings(_props: any) {
  const vm = usePageState(pageState, _props);
  const w = vm.weather();
  return (
    <NativeView className="weather-settings">
      <SectionCard
        title="实时天气"
        description="命中天气、温度、下雨、风力等口令时，直接查询和风天气实况并播报，不依赖大模型联网搜索。需在和风天气控制台申请 API Key。"
      >
        <NativeView className="form-body">
          <SettingRow title="启用语音天气" subtitle="关闭后，天气问题仍走 AI 对话兜底。">
            <SlSwitch
              modelValue={!!w.enabled}
              onUpdateModelValue={($event: any) => {
                vm.persist({ enabled: !!$event });
              }}
              aria-label="启用语音天气"
            ></SlSwitch>
          </SettingRow>

          <SettingRow
            title="API Host"
            subtitle="开发版公共域名 https://devapi.qweather.com；控制台专属域名形如 https://xxx.qweatherapi.com。"
          >
            <SlInput
              modelValue={w.api_host || ''}
              placeholder="https://devapi.qweather.com"
              onUpdateModelValue={($event: any) => {
                Object.assign(w, { api_host: String($event) });
              }}
              onSubmit={() => vm.persist({ api_host: w.api_host })}
              aria-label="和风 API Host"
            ></SlInput>
          </SettingRow>

          <SettingRow
            title="Token（Bearer）"
            subtitle="JWT 凭据，以 Authorization: Bearer 发送；与 API KEY 二选一。"
          >
            <SlInput
              modelValue={w.token || ''}
              placeholder="留空则使用 API KEY"
              onUpdateModelValue={($event: any) => {
                Object.assign(w, { token: String($event) });
              }}
              onSubmit={() => vm.persist({ token: w.token })}
              aria-label="和风 Token"
            ></SlInput>
          </SettingRow>

          <SettingRow
            title="API KEY"
            subtitle="新版控制台创建的 API KEY，以 X-QW-Api-Key 请求头发送；与 Token 二选一。"
          >
            <SlInput
              modelValue={w.api_key || ''}
              placeholder="API KEY"
              onUpdateModelValue={($event: any) => {
                Object.assign(w, { api_key: String($event) });
              }}
              onSubmit={() => vm.persist({ api_key: w.api_key })}
              aria-label="和风 API KEY"
            ></SlInput>
          </SettingRow>

          <SettingRow
            title="查询地点"
            subtitle="城市名（如上海）、LocationID 或「经度,纬度」；城市名会经和风 GeoAPI 解析。默认上海。"
          >
            <SlInput
              modelValue={w.location || ''}
              placeholder="上海 / 121.47,31.23 / 101020100"
              onUpdateModelValue={($event: any) => {
                Object.assign(w, { location: String($event) });
              }}
              onSubmit={() => vm.persist({ location: w.location })}
              aria-label="天气地点"
            ></SlInput>
          </SettingRow>

          <NativeView className="weather-actions">
            <SlButton
              label="保存天气设置"
              variant="outlined"
              onClick={() =>
                vm.persist({
                  api_host: w.api_host,
                  token: w.token,
                  api_key: w.api_key,
                  location: w.location,
                })
              }
            ></SlButton>
          </NativeView>
        </NativeView>
      </SectionCard>
    </NativeView>
  );
}
