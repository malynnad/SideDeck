using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Image = System.Windows.Controls.Image;

namespace SideDeck
{
    public partial class MainWindow : Window
    {
        private const int DefaultPort = 8765;
        private const string DefaultToken = "563767";
        private const int SlotsCount = 8;
        private static readonly Regex UrlRegex = new Regex(@"https?://[^\s<>""']+", RegexOptions.IgnoreCase);
        private static readonly string[] IconExts = { ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico" };

        private readonly string _root;
        private readonly string _configFile;
        private readonly string _historyFile;
        private readonly string _iconsDir;
        private readonly string _dnsFile;
        private bool _dnsInit = true;
        private readonly string _proxyFile;
        private bool _proxyInit = true;
        private readonly string _batteryFile;
        private bool _batteryBuilding;
        private string _batterySig = "";
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        private readonly DispatcherTimer _saveTimer;
        private readonly DispatcherTimer _pollTimer;
        private readonly List<SlotRow> _rows = new List<SlotRow>();
        private bool _building = true;
        private bool _allowExit;
        private System.Windows.Forms.NotifyIcon _tray;
        private System.Windows.Forms.ContextMenu _trayMenu;
        private System.Windows.Forms.MenuItem _trayMonitorItem;
        private System.Windows.Forms.MenuItem _trayGpuItem;
        private System.Windows.Forms.MenuItem _traySysItem;
        private System.Windows.Forms.MenuItem _trayBatteryAnchor;
        private readonly List<System.Windows.Forms.MenuItem> _trayBatteryItems = new List<System.Windows.Forms.MenuItem>();
        private string _trayBattSig = "";
        private MonitorPanelWindow _monitorWindow;
        // 托盘左键手势与面板因失焦自动收起的时刻：用于区分“这次点击是关闭面板”还是“打开面板”
        private DateTime _monitorHiddenAt = DateTime.MinValue;
        private DateTime _trayLeftDownAt = DateTime.MinValue;
        private Dictionary<string, object> _lastGpu;
        private Dictionary<string, object> _lastCpu;
        private Dictionary<string, object> _lastMem;
        private List<object> _lastBattery = new List<object>();
        private int _ensureBusy;
        private DateTime _lastEnsure = DateTime.MinValue;
        private int _port;
        private string _token;
        private List<string> _history = new List<string>();

        private string BaseUrl { get { return "http://127.0.0.1:" + _port; } }

        private class SlotRow
        {
            public string Id;
            public TextBox Name;
            public TextBox Command;
            public TextBox Args;
            public TextBox Icon;
            public Image Preview;
            public Border Card;
        }

        public MainWindow()
        {
            InitializeComponent();
            _root = FindRoot();
            _configFile = Path.Combine(_root, "actions.json");
            _historyFile = Path.Combine(_root, "history.json");
            _iconsDir = Path.Combine(_root, "icons");
            _dnsFile = Path.Combine(_root, "dns.json");
            _proxyFile = Path.Combine(_root, "proxy.json");
            _batteryFile = Path.Combine(_root, "battery.json");

            var cfg = LoadConfig();
            _port = cfg.ContainsKey("port") ? Convert.ToInt32(cfg["port"]) : DefaultPort;
            _token = cfg.ContainsKey("token") ? Convert.ToString(cfg["token"]) : DefaultToken;
            PortBox.Text = _port.ToString();
            TokenBox.Text = _token;
            _history = LoadHistory();

            DnsCheck.IsChecked = LoadDnsEnabled();
            _dnsInit = false;
            ProxyCheck.IsChecked = LoadProxyEnabled();
            _proxyInit = false;

            _saveTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(350) };
            _saveTimer.Tick += (s, e) => { _saveTimer.Stop(); SaveSlots(true); };
            _pollTimer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(1.5) };
            _pollTimer.Tick += (s, e) => PollStatusAsync();

            BuildSlots(cfg);
            RenderHistory();
            _building = false;

            Loaded += (s, e) =>
            {
                InitTray();
                Task.Run(() => EnsureServer(false));
                PollStatusAsync();
                _pollTimer.Start();
                ReadClipSilent();
            };
            Closing += (s, e) =>
            {
                if (!_allowExit)
                {
                    // 只是收进托盘：服务、托盘信息与监控面板必须继续刷新，轮询定时器不能停
                    e.Cancel = true;
                    Hide();
                    _tray?.ShowBalloonTip(2500, "SideDeck", "控制台已收进托盘，服务与设备保持连接；右键托盘图标可彻底退出。", System.Windows.Forms.ToolTipIcon.Info);
                    return;
                }
                _saveTimer.Stop();
                _pollTimer.Stop();
                if (_tray != null)
                {
                    _tray.Visible = false;
                    _tray.Dispose();
                    _tray = null;
                }
                if (_monitorWindow != null)
                {
                    try { var mw = _monitorWindow; _monitorWindow = null; mw.Close(); } catch { }
                }
            };
        }

        private void InitTray()
        {
            System.Drawing.Icon icon = null;
            try
            {
                icon = System.Drawing.Icon.ExtractAssociatedIcon(System.Reflection.Assembly.GetExecutingAssembly().Location);
            }
            catch { }
            if (icon == null) icon = System.Drawing.SystemIcons.Application;

            _tray = new System.Windows.Forms.NotifyIcon { Icon = icon, Text = "SideDeck", Visible = true };
            _trayMenu = new System.Windows.Forms.ContextMenu();
            _trayMonitorItem = new System.Windows.Forms.MenuItem("显示监控面板", (s, e) => ToggleMonitorWindow());
            _trayMenu.MenuItems.Add(_trayMonitorItem);
            _trayMenu.MenuItems.Add("-");
            _trayGpuItem = new System.Windows.Forms.MenuItem("GPU 读取中…", (s, e) => ShowMonitorWindow());
            _traySysItem = new System.Windows.Forms.MenuItem("CPU -- · 内存 --", (s, e) => ShowMonitorWindow());
            _trayMenu.MenuItems.Add(_trayGpuItem);
            _trayMenu.MenuItems.Add(_traySysItem);
            _trayBatteryAnchor = new System.Windows.Forms.MenuItem("-");
            _trayMenu.MenuItems.Add(_trayBatteryAnchor);
            _trayMenu.MenuItems.Add("打开控制台", (s, e) => ShowWindow());
            _trayMenu.MenuItems.Add("-");
            _trayMenu.MenuItems.Add("停止服务并退出", (s, e) => ExitApp(true));
            _trayMenu.MenuItems.Add("仅退出控制台（保留服务）", (s, e) => ExitApp(false));
            _tray.ContextMenu = _trayMenu;
            // 左键单击托盘：切换无边框监控面板；右键仍是菜单（含调 DPI、打开控制台）
            _tray.MouseDown += (s, e) =>
            {
                if (e.Button == System.Windows.Forms.MouseButtons.Left)
                    _trayLeftDownAt = DateTime.UtcNow;
            };
            _tray.MouseUp += (s, e) =>
            {
                if (e.Button != System.Windows.Forms.MouseButtons.Left) return;
                Dispatcher.BeginInvoke(new Action(OnTrayLeftClick));
            };
        }

        private void OnTrayLeftClick()
        {
            var now = DateTime.UtcNow;
            if (_monitorWindow != null && _monitorWindow.IsVisible)
            {
                _monitorWindow.Hide();
                _monitorHiddenAt = now;
                return;
            }
            // 面板是在“这次左键按下托盘”的过程中因为失焦自动收起的：这次点击就是关闭手势，不要再弹出来。
            // 留 250ms 余量，兼容 WM_ACTIVATE 比托盘通知早到的情况。
            if (_monitorHiddenAt != DateTime.MinValue && _monitorHiddenAt >= _trayLeftDownAt.AddMilliseconds(-250))
            {
                _monitorHiddenAt = DateTime.MinValue;
                return;
            }
            ShowMonitorWindow();
        }

        private void ToggleMonitorWindow()
        {
            if (_monitorWindow != null && _monitorWindow.IsVisible)
            {
                _monitorWindow.Hide();
                _monitorHiddenAt = DateTime.UtcNow;
                return;
            }
            ShowMonitorWindow();
        }

        private void ShowMonitorWindow()
        {
            Dispatcher.Invoke(() =>
            {
                if (_monitorWindow == null)
                {
                    _monitorWindow = new MonitorPanelWindow(SetMouseDpi);
                    _monitorWindow.Closed += (o, e) => { _monitorWindow = null; SyncTrayMonitorText(); };
                    _monitorWindow.IsVisibleChanged += (o, e) => SyncTrayMonitorText();
                    _monitorWindow.Deactivated += (o, e) => { _monitorHiddenAt = DateTime.UtcNow; };
                    _monitorWindow.UpdateStats(_lastGpu, _lastCpu, _lastMem, _lastBattery);
                    _monitorWindow.Show();
                }
                if (!_monitorWindow.IsVisible) _monitorWindow.Show();
                _monitorWindow.Activate();
                // 从托盘点击弹出时强制抢到前台焦点：否则首次点击空白处不会触发失焦收起
                try
                {
                    var hwnd = new System.Windows.Interop.WindowInteropHelper(_monitorWindow).Handle;
                    if (hwnd != IntPtr.Zero) ForceForeground(hwnd);
                }
                catch { }
                SyncTrayMonitorText();
            });
        }

        private void ForceForeground(IntPtr hwnd)
        {
            IntPtr fg = GetForegroundWindow();
            if (fg == hwnd) return;
            uint dummy;
            uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
            uint curTid = GetCurrentThreadId();
            bool attached = fgTid != 0 && fgTid != curTid && AttachThreadInput(curTid, fgTid, true);
            keybd_event(0x12, 0, 0, UIntPtr.Zero); // Alt down：绕过前台锁定
            SetForegroundWindow(hwnd);
            BringWindowToTop(hwnd);
            keybd_event(0x12, 0, 2, UIntPtr.Zero); // Alt up
            if (attached) AttachThreadInput(curTid, fgTid, false);
        }

        private void SyncTrayMonitorText()
        {
            if (_trayMonitorItem == null) return;
            _trayMonitorItem.Text = _monitorWindow != null && _monitorWindow.IsVisible ? "隐藏监控面板" : "显示监控面板";
        }

        private void ShowWindow()
        {
            Dispatcher.Invoke(() =>
            {
                Show();
                WindowState = WindowState.Normal;
                Topmost = TopmostCheck.IsChecked == true;
                Activate();
                if (!_pollTimer.IsEnabled)
                {
                    _pollTimer.Start();
                    PollStatusAsync();
                }
            });
        }

        private void ExitApp(bool stopServer)
        {
            if (stopServer)
            {
                Task.Run(() =>
                {
                    try { HttpPost("/api/shutdown?token=" + Uri.EscapeDataString(_token), new { }, 2000); }
                    catch { }
                });
            }
            Dispatcher.Invoke(() => { _allowExit = true; Close(); });
        }

        private static string FindRoot()
        {
            string dir = AppDomain.CurrentDomain.BaseDirectory;
            for (int i = 0; i < 6; i++)
            {
                if (File.Exists(Path.Combine(dir, "server.js"))) return dir;
                string parent = Directory.GetParent(dir)?.FullName;
                if (string.IsNullOrEmpty(parent) || parent == dir) break;
                dir = parent;
            }
            return AppDomain.CurrentDomain.BaseDirectory;
        }

        private static List<object> DefaultSlots()
        {
            return new List<object>
            {
                new Dictionary<string, object> {
                    { "id", "slot1" }, { "label", "Steam" },
                    { "command", @"C:\Program Files (x86)\Steam\steam.exe" },
                    { "args", new object[0] }, { "icon", "slot1.png" } },
                new Dictionary<string, object> {
                    { "id", "slot2" }, { "label", "迅游加速器" },
                    { "command", @"C:\Program Files (x86)\xunyou\xunyou.exe" },
                    { "args", new object[0] }, { "icon", "slot2.png" } },
                new Dictionary<string, object> {
                    { "id", "slot3" }, { "label", "Edge 浏览器" },
                    { "command", @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" },
                    { "args", new object[0] }, { "icon", "slot3.png" } },
                new Dictionary<string, object> {
                    { "id", "slot4" }, { "label", "微信" },
                    { "command", @"C:\Program Files\Tencent\Weixin\Weixin.exe" },
                    { "args", new object[0] }, { "icon", "slot4.png" } },
                new Dictionary<string, object> {
                    { "id", "slot5" }, { "label", "记事本" },
                    { "command", @"C:\Windows\System32\notepad.exe" },
                    { "args", new object[0] }, { "icon", "slot5.png" } },
                new Dictionary<string, object> {
                    { "id", "slot6" }, { "label", "计算器" },
                    { "command", @"C:\Windows\System32\calc.exe" },
                    { "args", new object[0] }, { "icon", "slot6.png" } },
                new Dictionary<string, object> {
                    { "id", "slot7" }, { "label", "下载文件夹" },
                    { "command", "explorer.exe" },
                    { "args", new object[] { @"%USERPROFILE%\Downloads" } }, { "icon", "slot7.png" } },
                new Dictionary<string, object> {
                    { "id", "slot8" }, { "label", "锁定电脑" },
                    { "command", "rundll32.exe" },
                    { "args", new object[] { "user32.dll,LockWorkStation" } }, { "icon", "slot8.png" } },
            };
        }

        private bool LoadDnsEnabled()
        {
            try
            {
                if (File.Exists(_dnsFile))
                {
                    var d = _json.Deserialize<Dictionary<string, object>>(File.ReadAllText(_dnsFile, Encoding.UTF8));
                    if (d != null && d.ContainsKey("enabled")) return Convert.ToBoolean(d["enabled"]);
                }
            }
            catch { }
            return true;
        }

        private void SaveDnsEnabled(bool on)
        {
            Dictionary<string, object> d = null;
            try
            {
                if (File.Exists(_dnsFile)) d = _json.Deserialize<Dictionary<string, object>>(File.ReadAllText(_dnsFile, Encoding.UTF8));
            }
            catch { }
            if (d == null) d = new Dictionary<string, object>();
            d["enabled"] = on;
            try
            {
                File.WriteAllText(_dnsFile, _json.Serialize(d), new UTF8Encoding(false));
            }
            catch { }
        }

        private void DnsCheck_Changed(object sender, RoutedEventArgs e)
        {
            if (_dnsInit) return;
            SaveDnsEnabled(DnsCheck.IsChecked == true);
        }

        private void UpdateDnsStatus(Dictionary<string, object> st)
        {
            try
            {
                if (!st.ContainsKey("dns")) return;
                var dns = st["dns"] as Dictionary<string, object>;
                if (dns == null) return;
                string ip = st.ContainsKey("ip") ? Convert.ToString(st["ip"]) : "127.0.0.1";
                bool en = dns.ContainsKey("enabled") && Convert.ToBoolean(dns["enabled"]);
                bool lis = dns.ContainsKey("listening") && Convert.ToBoolean(dns["listening"]);
                int rules = dns.ContainsKey("rules") ? Convert.ToInt32(dns["rules"]) : 0;
                int blocked = dns.ContainsKey("blocked") ? Convert.ToInt32(dns["blocked"]) : 0;
                string err = dns.ContainsKey("error") ? Convert.ToString(dns["error"]) : "";
                if (!en)
                {
                    DnsText.Text = "已关闭（设备继续用路由器 DNS）";
                    DnsText.Foreground = Theme.Muted;
                }
                else if (!lis)
                {
                    DnsText.Text = "未启动：" + (string.IsNullOrEmpty(err) ? "正在启动…" : err);
                    DnsText.Foreground = Theme.Danger;
                }
                else
                {
                    DnsText.Text = "设备 Wi-Fi 的 DNS 填 " + ip + " · 规则 " + rules + " 条 · 已拦截 " + blocked + " 次";
                    DnsText.Foreground = Theme.Ok;
                }
            }
            catch { }
        }

        private bool LoadProxyEnabled()
        {
            try
            {
                if (File.Exists(_proxyFile))
                {
                    var d = _json.Deserialize<Dictionary<string, object>>(File.ReadAllText(_proxyFile, Encoding.UTF8));
                    if (d != null && d.ContainsKey("enabled")) return Convert.ToBoolean(d["enabled"]);
                }
            }
            catch { }
            return true;
        }

        private void SaveProxyEnabled(bool on)
        {
            Dictionary<string, object> d = null;
            try
            {
                if (File.Exists(_proxyFile)) d = _json.Deserialize<Dictionary<string, object>>(File.ReadAllText(_proxyFile, Encoding.UTF8));
            }
            catch { }
            if (d == null) d = new Dictionary<string, object>();
            d["enabled"] = on;
            try
            {
                File.WriteAllText(_proxyFile, _json.Serialize(d), new UTF8Encoding(false));
            }
            catch { }
        }

        private void ProxyCheck_Changed(object sender, RoutedEventArgs e)
        {
            if (_proxyInit) return;
            SaveProxyEnabled(ProxyCheck.IsChecked == true);
        }

        private void UpdateProxyStatus(Dictionary<string, object> st)
        {
            try
            {
                if (!st.ContainsKey("proxy")) return;
                var px = st["proxy"] as Dictionary<string, object>;
                if (px == null) return;
                string ip = st.ContainsKey("ip") ? Convert.ToString(st["ip"]) : "127.0.0.1";
                bool en = px.ContainsKey("enabled") && Convert.ToBoolean(px["enabled"]);
                bool lis = px.ContainsKey("listening") && Convert.ToBoolean(px["listening"]);
                int port = px.ContainsKey("port") ? Convert.ToInt32(px["port"]) : 8888;
                int injected = px.ContainsKey("injected") ? Convert.ToInt32(px["injected"]) : 0;
                int blocked = px.ContainsKey("blocked") ? Convert.ToInt32(px["blocked"]) : 0;
                string err = px.ContainsKey("error") ? Convert.ToString(px["error"]) : "";
                if (!en)
                {
                    ProxyText.Text = "已关闭（不需要隐藏广告框时保持关闭）";
                    ProxyText.Foreground = Theme.Muted;
                }
                else if (!lis)
                {
                    ProxyText.Text = "未启动：" + (string.IsNullOrEmpty(err) ? "正在启动…" : err);
                    ProxyText.Foreground = Theme.Danger;
                }
                else
                {
                    ProxyText.Text = "设备 Wi-Fi 代理填 " + ip + ":" + port + "（先装证书 /adblock-ca.crt）· 已净化 " + injected + " 页 · 拦截 " + blocked + " 次";
                    ProxyText.Foreground = Theme.Ok;
                }
            }
            catch { }
        }

        // ---------- 监控设备（外设电量） ----------

        private static string BatteryKindLabel(string kind)
        {
            switch (kind)
            {
                case "mouse": return "鼠标";
                case "headset": return "耳机";
                case "keyboard": return "键盘";
                case "gamepad": return "手柄";
                case "phone": return "手机";
                case "speaker": return "音箱";
                default: return "蓝牙";
            }
        }

        private void UpdateBatteryStatus(Dictionary<string, object> st)
        {
            try
            {
                object raw;
                if (!st.TryGetValue("batteryDevices", out raw)) return;
                var arr = AsObjectList(raw);
                string sig = _json.Serialize(arr);
                if (sig == _batterySig) return;
                _batterySig = sig;
                _batteryBuilding = true;
                BatteryPanel.Children.Clear();
                BatteryMsg.Foreground = Theme.Muted;
                if (arr.Count == 0)
                {
                    BatteryPanel.Children.Add(new TextBlock
                    {
                        Text = "暂未发现外设。连接蓝牙耳机 / 蓝牙鼠标 / GameSir 手柄后这里会出现设备，勾选即可在设备上显示。",
                        Foreground = Theme.Muted,
                        FontSize = 12,
                        TextWrapping = TextWrapping.Wrap,
                        Margin = new Thickness(0, 6, 0, 0)
                    });
                    BatteryMsg.Text = "";
                }
                else
                {
                    int onCount = 0;
                    foreach (var item in arr)
                    {
                        var d = item as Dictionary<string, object>;
                        if (d == null) continue;
                        string key = Str(d, "key");
                        if (string.IsNullOrEmpty(key)) continue;
                        string name = Str(d, "name");
                        if (string.IsNullOrEmpty(name)) name = "未知设备";
                        string kind = Str(d, "kind");
                        int pct = d.ContainsKey("percent") && d["percent"] != null ? Convert.ToInt32(d["percent"]) : -1;
                        bool connected = d.ContainsKey("connected") && Convert.ToBoolean(d["connected"]);
                        bool sleeping = d.ContainsKey("sleeping") && Convert.ToBoolean(d["sleeping"]);
                        bool charging = d.ContainsKey("charging") && Convert.ToBoolean(d["charging"]);
                        bool enabled = !d.ContainsKey("enabled") || Convert.ToBoolean(d["enabled"]);
                        if (enabled) onCount++;

                        var row = new Border
                        {
                            Background = Theme.Panel2,
                            BorderBrush = Theme.Line,
                            BorderThickness = new Thickness(1),
                            CornerRadius = new CornerRadius(0),
                            Padding = new Thickness(10, 8, 10, 8),
                            Margin = new Thickness(0, 0, 0, 6)
                        };
                        var grid = new Grid();
                        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(142) });

                        var cb = new CheckBox
                        {
                            Content = name,
                            IsChecked = enabled,
                            VerticalAlignment = VerticalAlignment.Center,
                            Style = (Style)FindResource("DarkCheck"),
                            Foreground = Theme.Paper,
                            ToolTip = BatteryKindLabel(kind) + " · " + key
                        };
                        string k = key;
                        string nm = name;
                        cb.Checked += (o, e) => SetBatteryEnabled(k, nm, true);
                        cb.Unchecked += (o, e) => SetBatteryEnabled(k, nm, false);
                        Grid.SetColumn(cb, 0);
                        grid.Children.Add(cb);

                        bool hasDpi = d.ContainsKey("dpi") && d["dpi"] is Dictionary<string, object>;
                        double? dpiNow = hasDpi ? NumOf(d["dpi"] as Dictionary<string, object>, "current") : null;
                        string stateText = BatteryKindLabel(kind) + " · " + (charging ? "充电中" : sleeping ? "休眠" : connected ? "在线" : "离线");
                        if (dpiNow.HasValue) stateText += " · " + Math.Round(dpiNow.Value).ToString("0") + " DPI";
                        var pctText = new TextBlock
                        {
                            Text = pct >= 0 ? pct + "%" : "--",
                            FontFamily = new System.Windows.Media.FontFamily("Consolas"),
                            FontWeight = FontWeights.Bold,
                            VerticalAlignment = VerticalAlignment.Center,
                            HorizontalAlignment = HorizontalAlignment.Right,
                            Margin = new Thickness(0, 0, 12, 0),
                            Foreground = pct >= 0
                                ? (pct <= 20 ? Theme.Danger : Theme.Paper)
                                : Theme.Muted
                        };
                        Grid.SetColumn(pctText, 1);
                        grid.Children.Add(pctText);

                        var state = new TextBlock
                        {
                            Text = stateText,
                            FontSize = 11.5,
                            FontFamily = new System.Windows.Media.FontFamily("Consolas"),
                            VerticalAlignment = VerticalAlignment.Center,
                            HorizontalAlignment = HorizontalAlignment.Right,
                            Foreground = connected && !sleeping ? Theme.Ok : Theme.Muted
                        };
                        Grid.SetColumn(state, 2);
                        grid.Children.Add(state);

                        row.Child = grid;
                        BatteryPanel.Children.Add(row);
                    }
                    BatteryMsg.Text = "共 " + arr.Count + " 个外设，已启用 " + onCount + " 个 · 勾选后立即同步到设备 · 每 10 秒刷新";
                }
                _batteryBuilding = false;
            }
            catch { _batteryBuilding = false; }
        }

        private void SetBatteryEnabled(string key, string name, bool on)
        {
            if (_batteryBuilding) return;
            try
            {
                var disabled = new List<string>();
                if (File.Exists(_batteryFile))
                {
                    try
                    {
                        var d = _json.Deserialize<Dictionary<string, object>>(File.ReadAllText(_batteryFile, Encoding.UTF8));
                        object raw;
                        if (d != null && d.TryGetValue("disabled", out raw))
                        {
                            foreach (var x in AsObjectList(raw)) if (x != null) disabled.Add(Convert.ToString(x));
                        }
                    }
                    catch { }
                }
                disabled.RemoveAll(x => x == key);
                if (!on) disabled.Add(key);
                File.WriteAllText(_batteryFile,
                    _json.Serialize(new Dictionary<string, object> { { "disabled", disabled } }),
                    new UTF8Encoding(false));
                BatteryMsg.Foreground = Theme.Ok;
                BatteryMsg.Text = (on ? "已启用：" : "已隐藏：") + name + " · " + DateTime.Now.ToString("HH:mm:ss");
            }
            catch (Exception ex)
            {
                BatteryMsg.Foreground = Theme.Danger;
                BatteryMsg.Text = "保存失败：" + ex.Message;
            }
        }

        private Dictionary<string, object> LoadConfig()
        {
            Dictionary<string, object> cfg = null;
            try
            {
                cfg = _json.Deserialize<Dictionary<string, object>>(File.ReadAllText(_configFile, Encoding.UTF8));
            }
            catch { }
            if (cfg == null) cfg = new Dictionary<string, object>();
            object rawSlots;
            var list = cfg.TryGetValue("slots", out rawSlots) ? AsObjectList(rawSlots) : new List<object>();
            bool allEmpty = list.Count == 0 || list.All(s =>
            {
                var d = s as Dictionary<string, object>;
                return d == null || (string.IsNullOrEmpty(Str(d, "label")) && string.IsNullOrEmpty(Str(d, "command")));
            });
            if (allEmpty) list = DefaultSlots();
            while (list.Count < SlotsCount)
                list.Add(new Dictionary<string, object> { { "id", "slot" + (list.Count + 1) }, { "label", "" }, { "command", "" }, { "args", new object[0] }, { "icon", "" } });
            cfg["slots"] = list.Take(SlotsCount).ToList();
            if (!cfg.ContainsKey("token")) cfg["token"] = DefaultToken;
            object rawPort;
            int port;
            if (!cfg.TryGetValue("port", out rawPort) || !int.TryParse(Convert.ToString(rawPort), out port) || port < 1 || port > 65535)
            { port = DefaultPort; cfg["port"] = port; }
            return cfg;
        }

        private void SaveConfig(Dictionary<string, object> cfg)
        {
            var sb = new StringBuilder();
            sb.AppendLine("{");
            sb.AppendLine("  \"port\": " + _port + ",");
            sb.AppendLine("  \"token\": \"" + JsonEscape(_token) + "\",");
            sb.AppendLine("  \"slots\": [");
            var slots = (List<object>)cfg["slots"];
            for (int i = 0; i < slots.Count; i++)
            {
                var s = (Dictionary<string, object>)slots[i];
                sb.AppendLine("    {");
                sb.AppendLine("      \"id\": \"" + JsonEscape(Str(s, "id")) + "\",");
                sb.AppendLine("      \"label\": \"" + JsonEscape(Str(s, "label")) + "\",");
                sb.AppendLine("      \"command\": \"" + JsonEscape(Str(s, "command")) + "\",");
                var args = s.ContainsKey("args") ? AsObjectList(s["args"]) : new List<object>();
                sb.Append("      \"args\": [");
                sb.Append(string.Join(", ", args.Select(a => "\"" + JsonEscape(Convert.ToString(a)) + "\"")));
                sb.AppendLine("],");
                sb.AppendLine("      \"icon\": \"" + JsonEscape(Str(s, "icon")) + "\"");
                sb.AppendLine(i == slots.Count - 1 ? "    }" : "    },");
            }
            sb.AppendLine("  ]");
            sb.AppendLine("}");
            File.WriteAllText(_configFile, sb.ToString(), new UTF8Encoding(false));
        }

        private static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            return d.TryGetValue(key, out v) && v != null ? Convert.ToString(v) : "";
        }

        // JavaScriptSerializer 的 JSON 数组可能是 object[] 也可能是 ArrayList，
        // 统一转成 List<object>，避免 as object[] 取到 null 被误判为空列表。
        private static List<object> AsObjectList(object raw)
        {
            var list = new List<object>();
            if (raw == null || raw is string) return list;
            var en = raw as System.Collections.IEnumerable;
            if (en != null)
            {
                foreach (var x in en) list.Add(x);
                return list;
            }
            list.Add(raw);
            return list;
        }

        private static string JsonEscape(string s)
        {
            if (s == null) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n").Replace("\t", "\\t");
        }

        private List<string> LoadHistory()
        {
            try
            {
                var arr = _json.Deserialize<string[]>(File.ReadAllText(_historyFile, Encoding.UTF8));
                return arr == null ? new List<string>() : arr.Take(6).ToList();
            }
            catch { return new List<string>(); }
        }

        private void SaveHistory()
        {
            try { File.WriteAllText(_historyFile, _json.Serialize(_history.Take(6).ToList()), new UTF8Encoding(false)); }
            catch { }
        }

        // ---------- 槽位界面 ----------

        private void BuildSlots(Dictionary<string, object> cfg)
        {
            var slots = (List<object>)cfg["slots"];
            for (int i = 0; i < SlotsCount; i++)
            {
                var s = (Dictionary<string, object>)slots[i];
                string sid = Str(s, "id");
                if (string.IsNullOrEmpty(sid)) sid = "slot" + (i + 1);
                int idx = i;

                var card = new Border { Style = (Style)FindResource("Card"), Margin = new Thickness(0, 0, 0, 5), Padding = new Thickness(8, 5, 8, 5) };
                var grid = new Grid();
                grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(32) });
                grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(104) });
                grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
                grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
                grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

                // 图标预览 + 槽位号角标
                var iconWrap = new Grid { Width = 28, Height = 28, VerticalAlignment = VerticalAlignment.Center };
                var preview = new Image { Width = 28, Height = 28, Stretch = Stretch.Uniform };
                iconWrap.Children.Add(preview);
                var badge = new Border
                {
                    Background = Theme.Accent,
                    CornerRadius = new CornerRadius(0),
                    Padding = new Thickness(3, 0, 3, 0),
                    HorizontalAlignment = HorizontalAlignment.Left,
                    VerticalAlignment = VerticalAlignment.Bottom,
                    Margin = new Thickness(-2, 0, 0, -2)
                };
                badge.Child = new TextBlock { Text = (i + 1).ToString(), FontSize = 9, FontFamily = new System.Windows.Media.FontFamily("Consolas"), FontWeight = FontWeights.Bold, Foreground = Theme.Ink };
                iconWrap.Children.Add(badge);
                Grid.SetColumn(iconWrap, 0);
                Grid.SetRow(iconWrap, 0);
                grid.Children.Add(iconWrap);

                var nameBox = new TextBox { Style = (Style)FindResource("Input"), Padding = new Thickness(6, 3, 6, 3), FontSize = 12, Margin = new Thickness(4, 0, 4, 0), VerticalAlignment = VerticalAlignment.Center };
                nameBox.Text = Str(s, "label");
                nameBox.ToolTip = "显示名称";
                Grid.SetColumn(nameBox, 1);
                Grid.SetRow(nameBox, 0);
                grid.Children.Add(nameBox);

                var cmdBox = new TextBox { Style = (Style)FindResource("Input"), Padding = new Thickness(6, 3, 6, 3), FontSize = 11.5, VerticalAlignment = VerticalAlignment.Center };
                cmdBox.Text = Str(s, "command");
                cmdBox.ToolTip = "本机程序路径（.exe / .lnk）";
                Grid.SetColumn(cmdBox, 2);
                Grid.SetRow(cmdBox, 0);
                grid.Children.Add(cmdBox);

                var btns = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(6, 0, 0, 0) };
                var browseBtn = new Button { Content = "程序", Style = (Style)FindResource("MiniBtn") };
                browseBtn.Click += (o, e) => ChooseProgram(idx);
                btns.Children.Add(browseBtn);
                var iconBtn = new Button { Content = "图标", Style = (Style)FindResource("MiniBtn") };
                iconBtn.Click += (o, e) => ChooseIcon(idx);
                btns.Children.Add(iconBtn);
                var clearBtn = new Button { Content = "×", Style = (Style)FindResource("MiniBtn"), ToolTip = "清除图标" };
                clearBtn.Click += (o, e) => ClearIcon(idx);
                btns.Children.Add(clearBtn);
                Grid.SetColumn(btns, 3);
                Grid.SetRow(btns, 0);
                grid.Children.Add(btns);

                var argsLine = new DockPanel { Margin = new Thickness(36, 3, 0, 0) };
                var argsLabel = new TextBlock { Text = "参数", FontSize = 11, Foreground = Theme.Muted, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 6, 0) };
                DockPanel.SetDock(argsLabel, Dock.Left);
                argsLine.Children.Add(argsLabel);
                var argsBox = new TextBox { Style = (Style)FindResource("Input"), Padding = new Thickness(6, 2, 6, 2), FontSize = 11, ToolTip = "启动参数，支持 {url} 占位" };
                var argsObj = s.ContainsKey("args") ? AsObjectList(s["args"]) : new List<object>();
                argsBox.Text = string.Join(" ", argsObj.Select(a => Convert.ToString(a)));
                argsLine.Children.Add(argsBox);
                Grid.SetColumn(argsLine, 1);
                Grid.SetColumnSpan(argsLine, 3);
                Grid.SetRow(argsLine, 1);
                grid.Children.Add(argsLine);

                card.Child = grid;
                SlotsPanel.Children.Add(card);

                var row = new SlotRow { Id = sid, Name = nameBox, Command = cmdBox, Args = argsBox, Preview = preview, Card = card };
                row.Icon = new TextBox { Text = Str(s, "icon") };
                _rows.Add(row);

                nameBox.TextChanged += (o, e) => ScheduleSave();
                cmdBox.TextChanged += (o, e) => ScheduleSave();
                argsBox.TextChanged += (o, e) => ScheduleSave();
                RefreshIconPreview(row);
            }
        }

        private void RefreshIconPreview(SlotRow row)
        {
            string file = row.Icon.Text.Trim();
            if (string.IsNullOrEmpty(file))
            {
                row.Preview.Source = null;
                return;
            }
            string path = Path.Combine(_iconsDir, file);
            if (!File.Exists(path))
            {
                row.Preview.Source = null;
                return;
            }
            try
            {
                var bmp = new BitmapImage();
                bmp.BeginInit();
                bmp.CacheOption = BitmapCacheOption.OnLoad;
                bmp.UriSource = new Uri(path, UriKind.Absolute);
                bmp.EndInit();
                row.Preview.Source = bmp;
            }
            catch { row.Preview.Source = null; }
        }

        private void ScheduleSave()
        {
            if (_building) return;
            _saveTimer.Stop();
            _saveTimer.Start();
        }

        private void SaveSlots(bool auto)
        {
            var slots = new List<object>();
            foreach (var r in _rows)
            {
                slots.Add(new Dictionary<string, object>
                {
                    { "id", r.Id },
                    { "label", r.Name.Text.Trim() },
                    { "command", r.Command.Text.Trim() },
                    { "args", r.Args.Text.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries) },
                    { "icon", r.Icon.Text.Trim() },
                });
            }
            var cfg = new Dictionary<string, object> { { "port", _port }, { "token", _token }, { "slots", slots } };
            try
            {
                SaveConfig(cfg);
                SlotMsg.Foreground = Theme.Ok;
                SlotMsg.Text = (auto ? "已自动同步到设备 · " : "已保存并同步到设备 · ") + DateTime.Now.ToString("HH:mm:ss");
            }
            catch (Exception ex)
            {
                SlotMsg.Foreground = Theme.Danger;
                SlotMsg.Text = "保存失败：" + ex.Message;
            }
        }

        private void SyncNow_Click(object sender, RoutedEventArgs e) { SaveSlots(false); }

        private void ChooseProgram(int idx)
        {
            var dlg = new Microsoft.Win32.OpenFileDialog
            {
                Title = "选择要打开的程序或快捷方式",
                Filter = "程序与快捷方式|*.exe;*.lnk;*.bat;*.cmd|所有文件|*.*"
            };
            if (dlg.ShowDialog() == true)
            {
                _rows[idx].Command.Text = dlg.FileName;
                if (string.IsNullOrWhiteSpace(_rows[idx].Name.Text))
                    _rows[idx].Name.Text = Path.GetFileNameWithoutExtension(dlg.FileName);
                ScheduleSave();
            }
        }

        private void ChooseIcon(int idx)
        {
            var dlg = new Microsoft.Win32.OpenFileDialog
            {
                Title = "选择图标文件（PNG / JPG / ICO / SVG / WebP）",
                Filter = "图标文件|*.png;*.jpg;*.jpeg;*.gif;*.webp;*.svg;*.ico|所有文件|*.*"
            };
            if (dlg.ShowDialog() != true) return;
            string name = PrepareIcon(dlg.FileName, _rows[idx].Id);
            if (!string.IsNullOrEmpty(name))
            {
                _rows[idx].Icon.Text = name;
                RefreshIconPreview(_rows[idx]);
                ScheduleSave();
            }
            else
            {
                SlotMsg.Foreground = Theme.Danger;
                SlotMsg.Text = "图标格式不支持或文件无法读取";
            }
        }

        private void ClearIcon(int idx)
        {
            string sid = _rows[idx].Id;
            if (Directory.Exists(_iconsDir))
                foreach (var f in Directory.GetFiles(_iconsDir, sid + ".*")) File.Delete(f);
            _rows[idx].Icon.Text = "";
            RefreshIconPreview(_rows[idx]);
            ScheduleSave();
        }

        private string PrepareIcon(string src, string slotId)
        {
            if (!File.Exists(src) || !IconExts.Contains(Path.GetExtension(src).ToLowerInvariant())) return "";
            Directory.CreateDirectory(_iconsDir);
            foreach (var f in Directory.GetFiles(_iconsDir, slotId + ".*")) File.Delete(f);

            string ext = Path.GetExtension(src).ToLowerInvariant();
            if (ext == ".svg")
            {
                string dstSvg = Path.Combine(_iconsDir, slotId + ".svg");
                File.Copy(src, dstSvg, true);
                return Path.GetFileName(dstSvg);
            }
            try
            {
                using (var img = System.Drawing.Image.FromFile(src))
                {
                    int w = img.Width, h = img.Height;
                    double scale = Math.Min(1.0, 256.0 / Math.Max(w, h));
                    int nw = Math.Max(1, (int)Math.Round(w * scale));
                    int nh = Math.Max(1, (int)Math.Round(h * scale));
                    using (var outBmp = new Bitmap(nw, nh, System.Drawing.Imaging.PixelFormat.Format32bppArgb))
                    using (var g = Graphics.FromImage(outBmp))
                    {
                        g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                        g.Clear(System.Drawing.Color.Transparent);
                        g.DrawImage(img, 0, 0, nw, nh);
                        string dstPng = Path.Combine(_iconsDir, slotId + ".png");
                        outBmp.Save(dstPng, ImageFormat.Png);
                        return Path.GetFileName(dstPng);
                    }
                }
            }
            catch
            {
                // WebP 等 System.Drawing 不支持的格式，直接复制原文件
                string dst = Path.Combine(_iconsDir, slotId + ext);
                File.Copy(src, dst, true);
                return Path.GetFileName(dst);
            }
        }

        // ---------- HTTP / 服务 ----------

        private string HttpGet(string path, string token, int timeoutMs)
        {
            var req = (System.Net.HttpWebRequest)System.Net.WebRequest.Create(BaseUrl + path + (path.Contains("?") ? "&" : "?") + "token=" + token);
            req.Proxy = null;
            req.Timeout = timeoutMs;
            using (var resp = (System.Net.HttpWebResponse)req.GetResponse())
            using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                return sr.ReadToEnd();
        }

        private void HttpPost(string path, object body, int timeoutMs)
        {
            var req = (System.Net.HttpWebRequest)System.Net.WebRequest.Create(BaseUrl + path);
            req.Method = "POST";
            req.Proxy = null;
            req.Timeout = timeoutMs;
            req.ContentType = "application/json; charset=utf-8";
            byte[] data = Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(body));
            req.ContentLength = data.Length;
            using (var stream = req.GetRequestStream()) stream.Write(data, 0, data.Length);
            using (var resp = (System.Net.HttpWebResponse)req.GetResponse()) resp.Close();
        }

        private void PollStatusAsync()
        {
            string token = _token;
            Task.Run(() =>
            {
                try { return HttpGet("/api/status", token, 1500); }
                catch { return null; }
            }).ContinueWith(t => Dispatcher.Invoke(() =>
            {
                if (t.Result != null)
                {
                    try
                    {
                        var st = _json.Deserialize<Dictionary<string, object>>(t.Result);
                        string ip = st.ContainsKey("ip") ? Convert.ToString(st["ip"]) : "127.0.0.1";
                        AddrBox.Text = "http://" + ip + ":" + _port + "/?token=" + _token;
                        int viewers = st.ContainsKey("viewerCount") ? Convert.ToInt32(st["viewerCount"]) : 0;
                        SetStatus(true, "服务已就绪", viewers);
                        UpdateDnsStatus(st);
                        UpdateProxyStatus(st);
                        UpdateBatteryStatus(st);
                        UpdateMonitor(st);
                        return;
                    }
                    catch { }
                }
                SetStatus(false, "服务未启动", 0);
                UpdateMonitor(null);
                DnsText.Text = "服务未启动";
                DnsText.Foreground = Theme.Muted;
                ProxyText.Text = "服务未启动";
                ProxyText.Foreground = Theme.Muted;
                if (BatteryPanel.Children.Count == 0 || _batterySig != "stopped")
                {
                    _batterySig = "stopped";
                    _batteryBuilding = true;
                    BatteryPanel.Children.Clear();
                    BatteryPanel.Children.Add(new TextBlock
                    {
                        Text = "服务未启动，暂时无法读取外设电量。",
                        Foreground = Theme.Muted,
                        FontSize = 12,
                        Margin = new Thickness(0, 6, 0, 0)
                    });
                    BatteryMsg.Text = "等待服务启动…";
                    _batteryBuilding = false;
                }
                AutoRestartServerIfNeeded();
            }));
        }

        // ---------- 托盘监控信息 ----------

        private static double? NumOf(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return null;
            double x;
            if (double.TryParse(Convert.ToString(v, System.Globalization.CultureInfo.InvariantCulture),
                System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out x)) return x;
            return null;
        }

        private static string KindLabelOf(string kind)
        {
            switch (kind)
            {
                case "mouse": return "鼠标";
                case "headset": return "耳机";
                case "keyboard": return "键盘";
                case "gamepad": return "手柄";
                case "phone": return "手机";
                case "speaker": return "音箱";
                default: return "蓝牙";
            }
        }

        // st 为 /api/status 的返回；st 为 null 表示服务未启动。stats 来自服务端每秒采集的实时数据。
        private void UpdateMonitor(Dictionary<string, object> st)
        {
            Dictionary<string, object> stats = null;
            if (st != null)
            {
                object raw;
                if (st.TryGetValue("stats", out raw)) stats = raw as Dictionary<string, object>;
            }

            _lastGpu = null;
            _lastCpu = null;
            _lastMem = null;
            _lastBattery = new List<object>();
            string gpuLine, sysLine, tip;

            if (stats == null)
            {
                gpuLine = st == null ? "GPU -- · 服务未启动" : "GPU -- · 等待采集…";
                sysLine = "CPU -- · 内存 --";
                tip = st == null ? "SideDeck · 服务未启动" : "SideDeck · 正在采集…";
            }
            else
            {
                object rawGpu, rawCpu, rawMem, rawBat;
                if (stats.TryGetValue("gpu", out rawGpu)) _lastGpu = rawGpu as Dictionary<string, object>;
                if (stats.TryGetValue("cpu", out rawCpu)) _lastCpu = rawCpu as Dictionary<string, object>;
                if (stats.TryGetValue("mem", out rawMem)) _lastMem = rawMem as Dictionary<string, object>;
                if (stats.TryGetValue("battery", out rawBat)) _lastBattery = AsObjectList(rawBat);

                double? temp = NumOf(_lastGpu, "temp");
                double? util = NumOf(_lastGpu, "util");
                double? power = NumOf(_lastGpu, "power");
                double? cpu = NumOf(_lastCpu, "usage");
                double? memPct = NumOf(_lastMem, "percent");

                string tempStr = temp.HasValue ? Math.Round(temp.Value).ToString("0") + "°C" : "--";
                string cpuStr = cpu.HasValue ? Math.Round(cpu.Value).ToString("0") + "%" : "--";
                string memStr = memPct.HasValue ? memPct.Value.ToString("0.#") + "%" : "--";

                gpuLine = _lastGpu == null
                    ? "GPU 不可用"
                    : "GPU " + tempStr + (util.HasValue ? " · 占用 " + Math.Round(util.Value).ToString("0") + "%" : "")
                        + (power.HasValue ? " · " + Math.Round(power.Value).ToString("0") + "W" : "");
                sysLine = "CPU " + cpuStr + " · 内存 " + memStr;

                tip = "GPU " + tempStr + " · CPU " + cpuStr + " · 内存 " + memStr;
                foreach (var x in _lastBattery)
                {
                    var d = x as Dictionary<string, object>;
                    if (d == null) continue;
                    double? bp = NumOf(d, "percent");
                    bool bc = d.ContainsKey("connected") && Convert.ToBoolean(d["connected"]);
                    if (!bc || !bp.HasValue || bp.Value < 0) continue;
                    string extra = " · " + Str(d, "name") + " " + Math.Round(bp.Value).ToString("0") + "%";
                    if ((tip + extra).Length <= 63) tip += extra;
                    else break;
                }
            }
            if (tip.Length > 63) tip = tip.Substring(0, 63);

            if (_trayGpuItem != null) _trayGpuItem.Text = gpuLine;
            if (_traySysItem != null) _traySysItem.Text = sysLine;
            UpdateTrayBatteryItems();
            if (_tray != null)
            {
                try { _tray.Text = tip; } catch { }
            }
            if (_monitorWindow != null) _monitorWindow.UpdateStats(_lastGpu, _lastCpu, _lastMem, _lastBattery);
        }

        private void UpdateTrayBatteryItems()
        {
            if (_trayMenu == null) return;
            var sig = new StringBuilder();
            foreach (var x in _lastBattery)
            {
                var d = x as Dictionary<string, object>;
                if (d == null) continue;
                sig.Append(Str(d, "name")).Append('|').Append(Str(d, "percent")).Append('|')
                   .Append(Str(d, "connected")).Append('|').Append(Str(d, "sleeping")).Append('|')
                   .Append(Str(d, "charging"));
                var dp = DpiOf(d);
                if (dp != null)
                {
                    sig.Append("|dpi:").Append(Str(dp, "current")).Append(':');
                    foreach (var o in AsObjectList(dp.ContainsKey("options") ? dp["options"] : null))
                        sig.Append(Convert.ToString(o)).Append(',');
                }
                sig.Append(';');
            }
            string s = sig.ToString();
            if (s == _trayBattSig) return;
            _trayBattSig = s;

            foreach (var it in _trayBatteryItems) _trayMenu.MenuItems.Remove(it);
            _trayBatteryItems.Clear();
            int idx = _trayBatteryAnchor != null ? _trayMenu.MenuItems.IndexOf(_trayBatteryAnchor) : -1;
            if (idx < 0) idx = _trayMenu.MenuItems.Count;

            foreach (var x in _lastBattery)
            {
                var d = x as Dictionary<string, object>;
                if (d == null) continue;
                string name = Str(d, "name");
                if (string.IsNullOrEmpty(name)) name = "未知设备";
                double? bp = NumOf(d, "percent");
                bool connected = d.ContainsKey("connected") && Convert.ToBoolean(d["connected"]);
                bool sleeping = d.ContainsKey("sleeping") && Convert.ToBoolean(d["sleeping"]);
                bool charging = d.ContainsKey("charging") && Convert.ToBoolean(d["charging"]);
                string pct = bp.HasValue && bp.Value >= 0 ? Math.Round(bp.Value).ToString("0") + "%" : "--";
                string state = charging ? "充电中" : sleeping ? "休眠" : connected ? "" : "未连接";
                string text = KindLabelOf(Str(d, "kind")) + " · " + name + "  " + pct + (state.Length > 0 ? "（" + state + "）" : "");
                System.Windows.Forms.MenuItem mi;
                var dpi = DpiOf(d);
                if (dpi != null)
                {
                    // 支持 HID++ 的鼠标：设备项展开为子菜单，可直接切换 DPI
                    mi = new System.Windows.Forms.MenuItem(text);
                    string devKey = Str(d, "key");
                    double? curD = NumOf(dpi, "current");
                    int cur = curD.HasValue ? (int)Math.Round(curD.Value) : -1;
                    var options = AsObjectList(dpi.ContainsKey("options") ? dpi["options"] : null);
                    if (options.Count == 0 && cur > 0) options.Add(cur);
                    mi.MenuItems.Add(new System.Windows.Forms.MenuItem("DPI（当前 " + (cur > 0 ? cur.ToString() : "--") + "）") { Enabled = false });
                    foreach (var ov in options)
                    {
                        int dpiVal;
                        if (!int.TryParse(Convert.ToString(ov), out dpiVal)) continue;
                        var opt = new System.Windows.Forms.MenuItem("DPI " + dpiVal, (o, e) => SetMouseDpi(devKey, dpiVal));
                        opt.Checked = dpiVal == cur;
                        mi.MenuItems.Add(opt);
                    }
                    mi.MenuItems.Add("-");
                    mi.MenuItems.Add(new System.Windows.Forms.MenuItem("打开监控面板", (o, e) => ShowMonitorWindow()));
                }
                else
                {
                    mi = new System.Windows.Forms.MenuItem(text, (o, e) => ShowMonitorWindow());
                }
                _trayMenu.MenuItems.Add(idx++, mi);
                _trayBatteryItems.Add(mi);
            }
        }

        private static Dictionary<string, object> DpiOf(Dictionary<string, object> d)
        {
            if (d == null || !d.ContainsKey("dpi")) return null;
            var dp = d["dpi"] as Dictionary<string, object>;
            if (dp == null) return null;
            double? cur = NumOf(dp, "current");
            if (!cur.HasValue || cur.Value <= 0) return null;
            return dp;
        }

        // 托盘菜单点击档位：后台 POST /api/mouse/dpi，失败用气泡提示原因
        private void SetMouseDpi(string key, int dpi)
        {
            string token = _token;
            Task.Run(() =>
            {
                try
                {
                    HttpPost("/api/mouse/dpi?token=" + Uri.EscapeDataString(token),
                        new Dictionary<string, object> { { "key", key }, { "dpi", dpi } }, 4000);
                    return "";
                }
                catch (System.Net.WebException wex)
                {
                    try
                    {
                        var resp = wex.Response as System.Net.HttpWebResponse;
                        if (resp != null)
                        {
                            using (resp)
                            using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                            {
                                var j = _json.Deserialize<Dictionary<string, object>>(sr.ReadToEnd());
                                if (j != null && j.ContainsKey("message")) return Convert.ToString(j["message"]);
                            }
                        }
                    }
                    catch { }
                    return "设置 DPI 失败，请确认鼠标在线";
                }
                catch (Exception ex)
                {
                    return "设置 DPI 失败：" + ex.Message;
                }
            }).ContinueWith(t => Dispatcher.Invoke(() =>
            {
                string err = t.IsFaulted || t.Result == null ? "设置 DPI 失败" : t.Result;
                if (!string.IsNullOrEmpty(err))
                {
                    if (_tray != null)
                    {
                        try { _tray.ShowBalloonTip(2500, "SideDeck · DPI", err, System.Windows.Forms.ToolTipIcon.Warning); } catch { }
                    }
                }
                else
                {
                    _trayBattSig = ""; // 下一次轮询重建托盘菜单，刷新勾选状态
                }
                PollStatusAsync();
            }));
        }

        private void SetStatus(bool ok, string text, int? viewers = null)
        {
            StatusDot.Fill = new SolidColorBrush(ok ? Theme.AccentColor : Theme.DangerColor);
            StatusText.Foreground = ok ? Theme.Paper : Theme.Danger;
            StatusText.Text = text;
            if (viewers.HasValue)
            {
                ViewerText.Text = viewers.Value > 0 ? "已连接 " + viewers.Value + " 台设备" : "等待设备连接";
                ViewerText.Foreground = viewers.Value > 0
                    ? Theme.Accent
                    : Theme.Muted;
            }
        }

        private string FindNode()
        {
            // 1) 随发布包附带的 node.exe（根目录、程序目录或 node\runtime 子目录），优先于系统 Node
            string[] bundledDirs =
            {
                _root,
                AppDomain.CurrentDomain.BaseDirectory,
                Path.Combine(_root, "node"),
                Path.Combine(_root, "runtime"),
            };
            foreach (var dir in bundledDirs)
            {
                if (string.IsNullOrEmpty(dir)) continue;
                string bundled = Path.Combine(dir, "node.exe");
                if (File.Exists(bundled)) return bundled;
            }
            // 2) 系统 PATH 中的 node
            string pathVar = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (var dir in pathVar.Split(';'))
            {
                if (string.IsNullOrWhiteSpace(dir)) continue;
                string candidate = Path.Combine(dir.Trim(), "node.exe");
                if (File.Exists(candidate)) return candidate;
            }
            // 3) 开发环境回退：WorkBuddy 内置 Node
            string versions = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".workbuddy", "binaries", "node", "versions");
            if (Directory.Exists(versions))
            {
                var exes = Directory.GetFiles(versions, "node.exe", SearchOption.AllDirectories).OrderByDescending(x => x);
                if (exes.Any()) return exes.First();
            }
            return "node.exe";
        }

        // 启动服务。返回 true 表示服务已就绪。并发/节流保护：同一时间只允许一次尝试，
        // force=false 时 6 秒内不重复尝试（供轮询失败后自动重试调用）。
        private bool EnsureServer(bool force)
        {
            if (System.Threading.Interlocked.CompareExchange(ref _ensureBusy, 1, 0) != 0) return false;
            try
            {
                if (!force && (DateTime.UtcNow - _lastEnsure).TotalSeconds < 6) return false;
                _lastEnsure = DateTime.UtcNow;

                try { HttpGet("/api/status", _token, 1500); return true; }
                catch { }

                string node = FindNode();
                string logPath = Path.Combine(_root, "server.log");
                int err;
                bool started = NativeProc.StartDetached(node, "server.js", _root, logPath, out err);
                if (!started)
                {
                    AppendLaunchLog("CreateProcess failed node=" + node + " cwd=" + _root + " err=" + err);
                    return false;
                }
                for (int i = 0; i < 25; i++)
                {
                    System.Threading.Thread.Sleep(200);
                    try { HttpGet("/api/status", _token, 1000); return true; }
                    catch { }
                }
                AppendLaunchLog("server not responding after launch node=" + node);
                return false;
            }
            catch (Exception ex)
            {
                AppendLaunchLog("EnsureServer exception: " + ex.Message);
                return false;
            }
            finally
            {
                System.Threading.Interlocked.Exchange(ref _ensureBusy, 0);
            }
        }

        private void AppendLaunchLog(string line)
        {
            try
            {
                File.AppendAllText(Path.Combine(_root, "server-launch.log"),
                    DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + line + "\r\n", Encoding.UTF8);
            }
            catch { }
        }

        // 轮询发现服务不在时调用：后台尝试重新拉起，不阻塞界面
        private void AutoRestartServerIfNeeded()
        {
            if (System.Threading.Volatile.Read(ref _ensureBusy) != 0) return;
            if ((DateTime.UtcNow - _lastEnsure).TotalSeconds < 6) return;
            Task.Run(() => EnsureServer(false));
        }

        // ---------- 剪贴板与推送 ----------

        private static string ExtractUrl(string text)
        {
            var m = UrlRegex.Match(text ?? "");
            return m.Success ? m.Value : (text ?? "").Trim();
        }

        private static string ReadClipboardText()
        {
            try { return Dispatcher.CurrentDispatcher.Invoke(() => Clipboard.ContainsText() ? Clipboard.GetText() : ""); }
            catch { return ""; }
        }

        private void ReadClipSilent()
        {
            string url = ExtractUrl(ReadClipboardText());
            if (!string.IsNullOrEmpty(url)) UrlBox.Text = url;
        }

        private void ReadClip_Click(object sender, RoutedEventArgs e)
        {
            string url = ExtractUrl(ReadClipboardText());
            if (!string.IsNullOrEmpty(url))
            {
                UrlBox.Text = url;
                PushMsg.Foreground = Theme.Ok;
                PushMsg.Text = "已从剪贴板读取网址";
            }
            else
            {
                PushMsg.Foreground = Theme.Danger;
                PushMsg.Text = "剪贴板里没有网址，请手动粘贴";
            }
        }

        private void CopyAddr_Click(object sender, RoutedEventArgs e)
        {
            try
            {
                Clipboard.SetText(AddrBox.Text);
                PushMsg.Foreground = Theme.Ok;
                PushMsg.Text = "访问地址与配对码已复制";
            }
            catch { }
        }

        private void UrlBox_KeyDown(object sender, KeyEventArgs e)
        {
            if (e.Key == Key.Enter) Push_Click(sender, new RoutedEventArgs());
        }

        private void Push_Click(object sender, RoutedEventArgs e)
        {
            string url = ExtractUrl(UrlBox.Text);
            if (string.IsNullOrEmpty(url))
            {
                PushMsg.Foreground = Theme.Danger;
                PushMsg.Text = "请先输入或粘贴网址";
                return;
            }
            if (!url.StartsWith("http://", StringComparison.OrdinalIgnoreCase) && !url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
                url = "https://" + url;
            UrlBox.Text = url;
            string mode = ((ComboBoxItem)ModeCombo.SelectedItem).Content.ToString();
            var body = new Dictionary<string, object> { { "url", url }, { "mode", mode } };

            Task.Run(() =>
            {
                try { HttpPost("/api/open", body, 4000); return ""; }
                catch (Exception ex) { return ex.Message; }
            }).ContinueWith(t => Dispatcher.Invoke(() =>
            {
                if (string.IsNullOrEmpty(t.Result))
                {
                    _history = _history.Where(u => u != url).Take(5).ToList();
                    _history.Insert(0, url);
                    SaveHistory();
                    RenderHistory();
                    SetStatus(true, "服务已就绪");
                    PushMsg.Foreground = Theme.Ok;
                    PushMsg.Text = "已推送到设备：" + url;
                }
                else
                {
                    SetStatus(false, "服务未启动");
                    PushMsg.Foreground = Theme.Danger;
                    PushMsg.Text = "推送失败：" + t.Result;
                }
            }));
        }

        private void RenderHistory()
        {
            HistoryPanel.Children.Clear();
            foreach (var u in _history)
            {
                string label = u.Length <= 62 ? u : u.Substring(0, 59) + "...";
                var btn = new Button { Content = label, Style = (Style)FindResource("HistoryBtn"), ToolTip = u };
                string target = u;
                btn.Click += (s, e) => { UrlBox.Text = target; Push_Click(s, e); };
                HistoryPanel.Children.Add(btn);
            }
        }

        private void ApplyServer_Click(object sender, RoutedEventArgs e)
        {
            int port;
            if (!int.TryParse(PortBox.Text.Trim(), out port) || port < 1 || port > 65535)
            {
                SettingsMsg.Foreground = Theme.Danger;
                SettingsMsg.Text = "端口需为 1–65535 的整数";
                return;
            }
            string token = TokenBox.Text.Trim();
            if (!Regex.IsMatch(token, @"^\d{6}$"))
            {
                SettingsMsg.Foreground = Theme.Danger;
                SettingsMsg.Text = "密钥需为 6 位数字";
                return;
            }

            int oldPort = _port;
            bool portChanged = port != oldPort;
            _port = port;
            _token = token;
            PortBox.Text = port.ToString();
            TokenBox.Text = token;
            try { SaveSlots(true); } catch { }

            if (!portChanged)
            {
                SettingsMsg.Foreground = Theme.Ok;
                SettingsMsg.Text = "密钥已更新，请用新地址打开设备";
                Task.Run(() => EnsureServer(true));
                PollStatusAsync();
                return;
            }

            SettingsMsg.Foreground = Theme.Warn;
            SettingsMsg.Text = "正在切换到端口 " + port + "…";
            string shutdownUrl = "http://127.0.0.1:" + oldPort + "/api/shutdown?token=" + Uri.EscapeDataString(token);
            Task.Run(() =>
            {
                try
                {
                    var req = (System.Net.HttpWebRequest)System.Net.WebRequest.Create(shutdownUrl);
                    req.Method = "POST";
                    req.Proxy = null;
                    req.Timeout = 1200;
                    req.ContentLength = 0;
                    using (var resp = (System.Net.HttpWebResponse)req.GetResponse()) resp.Close();
                }
                catch { }
                System.Threading.Thread.Sleep(350);
            }).ContinueWith(t => Dispatcher.Invoke(() =>
            {
                EnsureServer(true);
                PollStatusAsync();
                bool ok = false;
                try { HttpGet("/api/status", _token, 1200); ok = true; } catch { }
                SettingsMsg.Foreground = ok ? Theme.Ok : Theme.Danger;
                SettingsMsg.Text = ok ? "端口已改为 " + _port + "，请用新地址打开设备" : "新端口启动失败，可能已被占用";
            }));
        }

        private void TopmostCheck_Changed(object sender, RoutedEventArgs e)
        {
            Topmost = TopmostCheck.IsChecked == true;
        }

        // 无边框窗口：拖动顶部品牌条移动窗口
        private void BrandBar_MouseLeftButtonDown(object sender, MouseButtonEventArgs e)
        {
            if (e.ButtonState != MouseButtonState.Pressed) return;
            try { DragMove(); } catch { /* 未持有鼠标按键时忽略 */ }
        }

        // 让 DWM 按暗色绘制残留的系统边框/圆角，避免浅色主题下露出白边
        protected override void OnSourceInitialized(EventArgs e)
        {
            base.OnSourceInitialized(e);
            try
            {
                IntPtr hwnd = new System.Windows.Interop.WindowInteropHelper(this).Handle;
                int on = 1;
                if (DwmSetWindowAttribute(hwnd, 20, ref on, sizeof(int)) != 0)
                    DwmSetWindowAttribute(hwnd, 19, ref on, sizeof(int));
            }
            catch { /* 旧版系统无此接口时忽略 */ }
        }

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

        // 右上角关闭按钮：与系统关闭一致，收进托盘、服务继续运行
        private void CloseWindow_Click(object sender, RoutedEventArgs e)
        {
            Close();
        }

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
        [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
        [DllImport("user32.dll")] private static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    }

    internal static class NativeProc
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            public bool bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
            public short wShowWindow, cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput, hStdOutput, hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess, hThread;
            public int dwProcessId, dwThreadId;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateFile(string name, uint access, uint share, SECURITY_ATTRIBUTES sa, uint creation, uint attributes, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
        [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr h);

        public static bool StartDetached(string exe, string args, string cwd, string logFile, out int lastError)
        {
            lastError = 0;
            var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = true };
            IntPtr log = CreateFile(logFile, 0x40000000, 2, sa, 4, 0x80, IntPtr.Zero); // GENERIC_WRITE, FILE_SHARE_READ|WRITE, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL
            bool hasLog = log != IntPtr.Zero && log != new IntPtr(-1);
            int logErr = hasLog ? 0 : Marshal.GetLastWin32Error();
            var si = hasLog
                ? new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)), dwFlags = 0x100, hStdOutput = log, hStdError = log } // STARTF_USESTDHANDLES
                : new STARTUPINFO { cb = Marshal.SizeOf(typeof(STARTUPINFO)) };
            PROCESS_INFORMATION pi;
            // DETACHED_PROCESS (0x8) | CREATE_NEW_PROCESS_GROUP (0x200)：与 Python 版一致，保证 server.js 再启动 GUI 程序可见
            bool ok = CreateProcess(exe, "\"" + exe + "\" " + args, IntPtr.Zero, IntPtr.Zero, hasLog, 0x208, IntPtr.Zero, cwd, ref si, out pi);
            if (!ok) lastError = Marshal.GetLastWin32Error();
            else if (!hasLog) lastError = logErr;
            if (hasLog) CloseHandle(log);
            if (ok) { CloseHandle(pi.hProcess); CloseHandle(pi.hThread); }
            return ok;
        }
    }
}
