import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "@lynx-js/react";
import { getTheme, onPush, onThemeChange } from "@songloft/lynx-plugin-sdk";
import { CompactSettingsContext, ThemeContext } from "./ui/theme";
import { useObservedFields, classes } from "./page-state";
import {
  consumeBack,
  closePage,
  installHostBack,
  navigation,
} from "./runtime";
import * as store from "./store";
import { SlIcon, SlButton, SlStatusChip, SlCheckbox } from "./ui/native";
import DeviceSettings from "./views/settings/DeviceSettings";
import WeatherSettings from "./views/settings/WeatherSettings";

const { state } = store;
const Viewport = createContext({ width: 390, height: 800 });

const categories = [
  {
    id: "device",
    icon: "speaker_group",
    title: "设备",
    description: "服务器和账号设备",
    component: DeviceSettings,
  },
  {
    id: "weather",
    icon: "my_location",
    title: "天气",
    description: "和风天气实况查询与播报",
    component: WeatherSettings,
  },
];
const categoryGroups = [categories];

function Modal({
  children,
  close,
  className,
}: any) {
  return (
    <view
      flatten={false}
      className={classes(["modal-mask", className])}
      catchtap={close}
    >
      <view flatten={false} className="modal-card" catchtap={() => {}}>
        {children}
        <SlButton label="关闭" onClick={close} />
      </view>
    </view>
  );
}

function Settings() {
  useObservedFields(() => [
    navigation.settingsCategory,
    navigation.page,
    navigation.hostVisible,
    state.accounts.length,
    store.managedDevices.value.length,
    state.config.conversation_monitor_enabled,
    state.config.scheduled_tasks_enabled,
    state.schedules.length,
    state.configSaving,
    state.configSaveState,
    state.configSaveError,
  ]);
  const { width } = useContext(Viewport),
    wide = width >= 600;
  const current =
    navigation.settingsCategory ||
    (wide && navigation.page === "settings" ? "device" : "");
  const category = categories.find((item) => item.id === current);
  const [visited, setVisited] = useState<string[]>([]);
  useEffect(() => {
    if (current)
      setVisited((items) =>
        items.includes(current) ? items : [...items, current],
      );
  }, [current]);
  function subtitle(id: string, fallback: string) {
    if (id === "device" && state.accounts.length)
      return `${state.accounts.length} 个账号 · ${store.managedDevices.value.length} 台受管理设备`;
    if (id === "voice" && state.config.conversation_monitor_enabled)
      return "监听运行中 · 口令与智能搜索";
    if (id === "schedule" && state.schedules.length)
      return `${state.schedules.length} 个任务 · ${state.config.scheduled_tasks_enabled ? "已启用" : "已暂停"}`;
    return fallback;
  }
  function status(id: string) {
    if (id === "device")
      return state.accounts.length
        ? `${store.managedDevices.value.length} 台`
        : "待配置";
    if (id === "voice")
      return state.config.conversation_monitor_enabled ? "运行中" : "未启用";
    if (id === "schedule")
      return state.config.scheduled_tasks_enabled ? "已启用" : "已暂停";
    return "";
  }
  return (
    <view className="settings-page">
      <view
        className={classes([
          "page-toolbar",
          "settings-toolbar",
          !wide && category && "settings-toolbar-subpage",
        ])}
      >
        <SlButton
          variant="icon"
          icon="chevron_left"
          title="返回"
          onClick={() =>
            wide && !navigation.editorOpen && !navigation.playerPopup
              ? ((navigation.settingsCategory = ""), closePage())
              : consumeBack()
          }
        />
        <text className="page-title" text-maxline="1">
          {!wide && category ? category.title : "设置"}
        </text>
        <text
          className={classes([
            "config-save-status",
            state.configSaveState === "error" && "error",
          ])}
        >
          {state.configSaving
            ? "正在保存…"
            : state.configSaveState === "error"
              ? "有更改未保存"
              : state.configSaveState === "saved"
                ? "更改已保存"
                : ""}
        </text>
      </view>
      {state.configSaveState === "error" && (
        <view className="config-save-error">
          <text>保存失败：{state.configSaveError}</text>
          <SlButton
            label="重试保存"
            disabled={state.configSaving}
            onClick={() => {
              void store.retryConfigSave();
            }}
          />
        </view>
      )}
      <CompactSettingsContext.Provider value={!wide}>
        <view className="settings-layout">
          {(wide || !current) && (
            <view
              className="settings-menu-panel"
              style={{ display: wide || !current ? "flex" : "none" }}
            >
              <scroll-view className="settings-menu" scroll-y>
                {categoryGroups.map((group) => (
                  <view className="settings-menu-group" key={group[0].id}>
                    {group.map((item) => (
                      <view
                        key={item.id}
                        className={classes([
                          "category",
                          current === item.id && "selected",
                        ])}
                        bindtap={() => {
                          navigation.settingsCategory = item.id;
                        }}
                      >
                        <view className="settings-nav-icon">
                          <SlIcon name={item.icon} color="muted" />
                        </view>
                        <view className="settings-nav-content">
                          <view className="settings-nav-copy">
                            <text className="settings-nav-title">
                              {item.title}
                            </text>
                            <text
                              className="settings-nav-subtitle"
                              text-maxline="1"
                            >
                              {subtitle(item.id, item.description)}
                            </text>
                          </view>
                          {wide && status(item.id) && (
                            <SlStatusChip
                              label={status(item.id)}
                              tone={
                                item.id === "device" && !state.accounts.length
                                  ? "warning"
                                  : "neutral"
                              }
                            />
                          )}
                          <view className="category-chevron">
                            <SlIcon name="chevron_right" color="muted" />
                          </view>
                        </view>
                      </view>
                    ))}
                  </view>
                ))}
              </scroll-view>
            </view>
          )}
          <view
            flatten={false}
            className="settings-detail"
            style={{ display: wide || current ? "flex" : "none" }}
          >
            {categories
              .filter((item) => visited.includes(item.id))
              .map((item) => (
                <view
                  key={item.id}
                  flatten={false}
                  className="settings-panel"
                  style={{
                    display: current === item.id ? "flex" : "none",
                    visibility: current === item.id ? "visible" : "hidden",
                  }}
                >
                  <scroll-view className="settings-scroll" scroll-y>
                    {wide && (
                      <view className="settings-header">
                        <text className="settings-title">{item.title}</text>
                        <text className="settings-description">
                          {subtitle(item.id, item.description)}
                        </text>
                      </view>
                    )}
                    <item.component
                      active={current === item.id && navigation.hostVisible}
                    />
                  </scroll-view>
                </view>
              ))}
          </view>
        </view>
      </CompactSettingsContext.Provider>
    </view>
  );
}

export function App() {
  useObservedFields(() => [
    navigation.page,
    state.confirm,
    state.snackbar,
  ]);
  const [theme, setTheme] = useState(getTheme());
  const [width, setWidth] = useState(390);
  const [height, setHeight] = useState(800);
  const viewport = useMemo(
    () => ({ width, height }),
    [width, height],
  );
  const measure = () => {
    try {
      lynx
        .createSelectorQuery()
        .select("#miot-app")
        .invoke({
          method: "boundingClientRect",
          success: (rect: any) => {
            if (rect.width > 0) setWidth(rect.width);
            if (rect.height > 0) setHeight(rect.height);
          },
        })
        .exec();
    } catch {}
  };
  useEffect(measure, []);
  useEffect(() => {
    navigation.wideLayout = width >= 600;
  }, [width]);
  useEffect(() => onThemeChange(setTheme), []);
  useEffect(() => {
    const back = installHostBack();
    void store.initialize();
    const lifecycle = onPush((event, raw) => {
      if (event === "lifecycle") {
        const phase = JSON.parse(String(raw)).state;
        if (phase === "resumed") {
          store.setAppVisible(true);
          navigation.hostVisible = true;
        } else if (phase === "paused") {
          store.setAppVisible(false);
          navigation.hostVisible = false;
        }
      }
    });
    return () => {
      lifecycle();
      back();
      store.disposeStore();
    };
  }, []);
  return (
    <ThemeContext.Provider value={theme}>
      <view
        id="miot-app"
        flatten={false}
        bindlayoutchange={(event: any) => {
          const next = event.detail?.width || event.detail?.layout?.width;
          const nextHeight = event.detail?.height;
          if (nextHeight > 0) setHeight(nextHeight);
          if (next > 0) setWidth(next);
          else measure();
        }}
        className={classes([
          "miot-app",
          theme === "dark" && "dark",
          width < 600 && "narrow",
          width < 960 && "tablet",
          width < 360 && "compact",
          width >= 960 && "wide-display",
          width >= 600 && height < 480 && "short-wide",
        ])}
      >
        <Viewport.Provider value={viewport}>
          <view
            id="miot-settings-content"
            className="settings-shell"
            flatten={false}
          >
            <Settings />
          </view>
        </Viewport.Provider>
        {state.confirm.open && (
          <Modal
            className="confirm-overlay"
            close={() => store.resolveConfirm(false)}
          >
            <text className="section-title">{state.confirm.title}</text>
            <text className="section-title">{state.confirm.message}</text>
            {state.confirm.checkbox && (
              <view className="row">
                <SlCheckbox
                  modelValue={state.confirm.checkbox.checked}
                  onUpdateModelValue={(value: boolean) => {
                    if (state.confirm.checkbox)
                      state.confirm.checkbox.checked = value;
                  }}
                />
                <text>{state.confirm.checkbox.label}</text>
              </view>
            )}
            <SlButton
              variant="filled"
              label={state.confirm.confirmText}
              onClick={() => store.resolveConfirm(true)}
            />
          </Modal>
        )}
        {state.snackbar && (
          <view
            event-through
            className={classes(["snackbar", state.snackbar.kind])}
          >
            <text>{state.snackbar.text}</text>
          </view>
        )}
      </view>
    </ThemeContext.Provider>
  );
}

