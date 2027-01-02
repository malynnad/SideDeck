using System;
using System.Collections.Generic;
using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Shapes;

namespace SideDeck
{
    // 托盘弹出的轻量实时监控面板（墨色工业终端主题，与 PWA 端同一套色板）
    internal class MonitorPanelWindow : Window
    {
        private static readonly FontFamily Mono = new FontFamily("Consolas");
        private static readonly Brush Muted = Theme.Muted;
        private static readonly Brush TextBrush = Theme.Paper;
        private static readonly Brush Paper2 = Theme.Paper2;
        private static readonly Brush Accent = Theme.Accent;
        private static readonly Brush OkBrush = Theme.Ok;
        private static readonly Brush WarnBrush = Theme.Warn;
        private static readonly Brush DangerBrush = Theme.Danger;
        private static readonly Brush TrackBrush = Theme.Well;
        private static readonly Brush TagBg = Theme.Panel2;

        private readonly TextBlock _gpuName;
        private readonly TextBlock _updated;
        private readonly TextBlock _gpuTemp;
        private readonly TextBlock _gpuDetail;
        private readonly TextBlock _gpuPower;
        private readonly TextBlock _cpuVal;
        private readonly TextBlock _cpuSub;
        private readonly TextBlock _memVal;
        private readonly TextBlock _memSub;
        private readonly TextBlock _empty;
        private readonly StackPanel _batteryPanel;
        private readonly Border _pinBtn;
        private readonly Action<string, int> _setDpi;
        private Path _pinIcon;
        private bool _pinned;

        private string _batterySig = null;
        private bool _autoPos = true;
        private bool _settingPos;
        private bool _positionedOnce;
        private DateTime _shownAt = DateTime.MinValue;

        public MonitorPanelWindow(Action<string, int> setDpi = null)
        {
            _setDpi = setDpi;
            Title = "SideDeck 实时监控";
            Width = 360;
            SizeToContent = SizeToContent.Height;
            ResizeMode = ResizeMode.NoResize;
            // 无边框无标题栏的小挂窗：透明底 + 内层描边面板 + 投影，点击别处自动收起
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            ShowInTaskbar = false;
            Topmost = true;
            FontFamily = new FontFamily("Microsoft YaHei UI");
            FontSize = 13;
            Foreground = TextBrush;
            WindowStartupLocation = WindowStartupLocation.Manual;

            var root = new StackPanel { Margin = new Thickness(12, 10, 12, 0) };
            var frame = new Border
            {
                Background = Theme.Bg,
                BorderBrush = Theme.Line2,
                BorderThickness = new Thickness(1),
                Margin = new Thickness(12),
                Effect = new DropShadowEffect
                {
                    BlurRadius = 18,
                    ShadowDepth = 3,
                    Direction = 315,
                    Opacity = 0.62,
                    Color = Colors.Black
                },
                Child = root
            };
            Content = frame;

            // 终端标头（同时作为拖动把手）
            var top = new Grid { Margin = new Thickness(0, 0, 0, 10), Background = Brushes.Transparent };
            top.MouseLeftButtonDown += (s, e) =>
            {
                if (e.ButtonState != MouseButtonState.Pressed) return;
                try { DragMove(); } catch { /* 未持有鼠标按键时忽略 */ }
            };
            top.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            top.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            top.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            top.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var mark = new Border { Background = Accent, Width = 22, Height = 22, Child = new TextBlock { Text = "SD", FontFamily = Mono, FontSize = 9, FontWeight = FontWeights.Bold, Foreground = Theme.Ink, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center } };
            Grid.SetColumn(mark, 0);
            top.Children.Add(mark);
            var topTitle = new TextBlock { Text = "SIDEDECK // MONITOR", FontFamily = Mono, FontSize = 10, FontWeight = FontWeights.Bold, Foreground = Accent, Margin = new Thickness(8, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(topTitle, 1);
            top.Children.Add(topTitle);
            _updated = new TextBlock { Text = "", FontFamily = Mono, FontSize = 10, Foreground = Muted, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(_updated, 2);
            top.Children.Add(_updated);

            // 图钉：置顶开关。黄色 = 已置顶（不随失焦收起）；灰色 = 未置顶（点空白处收起）
            _pinIcon = new Path
            {
                Data = Geometry.Parse(PinPath),
                Fill = Muted,
                Stretch = Stretch.Uniform,
                Width = 11,
                Height = 11,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center,
                RenderTransformOrigin = new Point(0.5, 0.5),
                RenderTransform = new RotateTransform(-40)
            };
            _pinBtn = new Border
            {
                Width = 22,
                Height = 22,
                Background = Theme.Panel2,
                BorderBrush = Theme.Line2,
                BorderThickness = new Thickness(1),
                Margin = new Thickness(10, 0, 0, 0),
                Cursor = Cursors.Hand,
                ToolTip = "置顶：黄色时面板固定在最前，取消后点击空白处收起",
                Child = _pinIcon
            };
            // 阻止冒泡到标头的 DragMove，否则按下图钉会变成拖窗口
            _pinBtn.PreviewMouseLeftButtonDown += (s, e) => { e.Handled = true; };
            _pinBtn.MouseLeftButtonUp += (s, e) => { e.Handled = true; TogglePin(); };
            Grid.SetColumn(_pinBtn, 3);
            top.Children.Add(_pinBtn);
            root.Children.Add(top);

            // GPU 主卡
            var gpuCard = MakeCard(12, 10, 12, 12);
            var gpuStack = new StackPanel();
            gpuCard.Child = gpuStack;
            var head = new Grid();
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            _gpuName = new TextBlock { Text = "GPU", Foreground = Muted, FontSize = 11.5, TextTrimming = TextTrimming.CharacterEllipsis };
            Grid.SetColumn(_gpuName, 0);
            head.Children.Add(_gpuName);
            var tag = new TextBlock { Text = "TEMPERATURE", Foreground = Theme.Faint, FontFamily = Mono, FontSize = 9, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(tag, 1);
            head.Children.Add(tag);
            gpuStack.Children.Add(head);

            var body = new Grid { Margin = new Thickness(0, 4, 0, 0) };
            body.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            body.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var tempWrap = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Bottom };
            _gpuTemp = new TextBlock { Text = "--", FontFamily = Mono, FontSize = 42, FontWeight = FontWeights.Bold, Foreground = TextBrush, VerticalAlignment = VerticalAlignment.Bottom };
            var gpuUnit = new TextBlock { Text = "°C", FontFamily = Mono, FontSize = 14, Foreground = Accent, Margin = new Thickness(3, 0, 0, 9), VerticalAlignment = VerticalAlignment.Bottom };
            tempWrap.Children.Add(_gpuTemp);
            tempWrap.Children.Add(gpuUnit);
            Grid.SetColumn(tempWrap, 0);
            body.Children.Add(tempWrap);

            var detail = new StackPanel { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(8, 0, 0, 0) };
            _gpuDetail = new TextBlock { Text = "", FontSize = 11.5, Foreground = Theme.Paper2, HorizontalAlignment = HorizontalAlignment.Right, TextAlignment = TextAlignment.Right, TextWrapping = TextWrapping.Wrap };
            _gpuPower = new TextBlock { Text = "", FontSize = 11, Foreground = Muted, HorizontalAlignment = HorizontalAlignment.Right, TextAlignment = TextAlignment.Right, Margin = new Thickness(0, 3, 0, 0), TextWrapping = TextWrapping.Wrap };
            detail.Children.Add(_gpuDetail);
            detail.Children.Add(_gpuPower);
            Grid.SetColumn(detail, 1);
            body.Children.Add(detail);
            gpuStack.Children.Add(body);
            root.Children.Add(gpuCard);

            // CPU / 内存 两张小卡
            var duo = new Grid { Margin = new Thickness(0, 0, 0, 10) };
            duo.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            duo.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(8) });
            duo.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

            var cpuCard = MakeCard(10, 9, 10, 10);
            var cpuStack = new StackPanel();
            cpuCard.Child = cpuStack;
            cpuStack.Children.Add(new TextBlock { Text = "CPU 占用", Foreground = Muted, FontSize = 11 });
            _cpuVal = new TextBlock { Text = "--", FontFamily = Mono, FontSize = 24, FontWeight = FontWeights.Bold, Foreground = TextBrush, Margin = new Thickness(0, 2, 0, 0) };
            cpuStack.Children.Add(_cpuVal);
            _cpuSub = new TextBlock { Text = "", Foreground = Muted, FontSize = 10.5, TextTrimming = TextTrimming.CharacterEllipsis };
            cpuStack.Children.Add(_cpuSub);
            Grid.SetColumn(cpuCard, 0);
            duo.Children.Add(cpuCard);

            var memCard = MakeCard(10, 9, 10, 10);
            var memStack = new StackPanel();
            memCard.Child = memStack;
            memStack.Children.Add(new TextBlock { Text = "内存占用", Foreground = Muted, FontSize = 11 });
            _memVal = new TextBlock { Text = "--", FontFamily = Mono, FontSize = 24, FontWeight = FontWeights.Bold, Foreground = TextBrush, Margin = new Thickness(0, 2, 0, 0) };
            memStack.Children.Add(_memVal);
            _memSub = new TextBlock { Text = "", Foreground = Muted, FontSize = 10.5 };
            memStack.Children.Add(_memSub);
            Grid.SetColumn(memCard, 2);
            duo.Children.Add(memCard);
            root.Children.Add(duo);

            // 外设电量卡
            var batCard = MakeCard(12, 9, 12, 10);
            var batStack = new StackPanel();
            batCard.Child = batStack;
            var batHead = new Grid();
            batHead.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            batHead.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            batHead.Children.Add(new TextBlock { Text = "外设电量", Foreground = Muted, FontSize = 11 });
            var batTag = new TextBlock { Text = "DEVICES", Foreground = Theme.Faint, FontFamily = Mono, FontSize = 9, VerticalAlignment = VerticalAlignment.Center };
            Grid.SetColumn(batTag, 1);
            batHead.Children.Add(batTag);
            batStack.Children.Add(batHead);
            _empty = new TextBlock { Text = "等待数据…", Foreground = Muted, FontSize = 12, Margin = new Thickness(0, 6, 0, 0), TextWrapping = TextWrapping.Wrap };
            _batteryPanel = new StackPanel();
            batStack.Children.Add(_empty);
            batStack.Children.Add(_batteryPanel);
            root.Children.Add(batCard);

            
            ContentRendered += (s, e) =>
            {
                if (_autoPos) ResetPosition();
            };
            SizeChanged += (s, e) =>
            {
                if (_autoPos) ResetPosition();
            };
            LocationChanged += (s, e) =>
            {
                if (_positionedOnce && !_settingPos) _autoPos = false;
            };
            IsVisibleChanged += (s, e) =>
            {
                if (IsVisible)
                {
                    _shownAt = DateTime.UtcNow;
                    if (_autoPos) ResetPosition();
                }
            };
            Activated += (s, e) => { _shownAt = DateTime.UtcNow; };
            // 点击其他窗口 / 空白区域让面板失去焦点时收起；刚打开 250ms 内的失活不算（避免托盘点击误触）
            // 已置顶（_pinned）时不再自动收起
            Deactivated += (s, e) =>
            {
                if (_pinned) return;
                if ((DateTime.UtcNow - _shownAt).TotalMilliseconds < 250) return;
                Hide();
            };
            KeyDown += (s, e) =>
            {
                if (e.Key == Key.Escape) Hide();
            };
        }

        private void TogglePin()
        {
            _pinned = !_pinned;
            ApplyPin();
        }

        private void ApplyPin()
        {
            Topmost = true;
            _pinIcon.Fill = _pinned ? Accent : Muted;
            _pinBtn.BorderBrush = _pinned ? Accent : Theme.Line2;
            _pinBtn.Background = _pinned ? Theme.Panel : Theme.Panel2;
            _pinBtn.ToolTip = _pinned
                ? "已置顶：点击取消置顶，取消后点空白处收起"
                : "置顶：点击固定在最前，再点取消（灰色）后点空白处收起";
        }

        private void ResetPosition()
        {
            if (double.IsNaN(ActualWidth) || ActualWidth <= 0) return;
            var wa = SystemParameters.WorkArea;
            _settingPos = true;
            try
            {
                // 贴近右下角托盘；窗口内已有 12px 投影留白
                Left = wa.Right - ActualWidth - 4;
                Top = wa.Bottom - Math.Max(ActualHeight, 100) - 4;
                _positionedOnce = true;
            }
            finally { _settingPos = false; }
        }

        private static Border MakeCard(double l, double t, double r, double b)
        {
            return new Border
            {
                Background = Theme.Panel,
                BorderBrush = Theme.Line,
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(0),
                Padding = new Thickness(l, t, r, b),
                Margin = new Thickness(0, 0, 0, 10)
            };
        }

        // gpu/cpu/mem 可能为 null（服务未启动）；battery 为已启用设备列表
        public void UpdateStats(Dictionary<string, object> gpu, Dictionary<string, object> cpu, Dictionary<string, object> mem, List<object> battery)
        {
            _updated.Text = DateTime.Now.ToString("HH:mm:ss");

            if (gpu == null)
            {
                _gpuName.Text = "GPU";
                _gpuTemp.Text = "--";
                _gpuTemp.Foreground = TextBrush;
                _gpuDetail.Text = "等待服务数据…";
                _gpuPower.Text = "";
            }
            else
            {
                string name = Str(gpu, "name");
                _gpuName.Text = string.IsNullOrEmpty(name) ? "GPU" : name;
                double? temp = Num(gpu, "temp");
                _gpuTemp.Text = temp.HasValue ? Math.Round(temp.Value).ToString("0") : "--";
                _gpuTemp.Foreground = !temp.HasValue ? TextBrush : temp.Value >= 85 ? DangerBrush : temp.Value >= 75 ? WarnBrush : TextBrush;

                var parts = new List<string>();
                double? util = Num(gpu, "util");
                parts.Add("占用 " + (util.HasValue ? Math.Round(util.Value).ToString("0") + "%" : "--"));
                double? used = Num(gpu, "memUsed");
                double? total = Num(gpu, "memTotal");
                if (used.HasValue && total.HasValue)
                    parts.Add("显存 " + (used.Value / 1024.0).ToString("0.0") + " / " + (total.Value / 1024.0).ToString("0.0") + " GB");
                _gpuDetail.Text = string.Join(" · ", parts);

                var p2 = new List<string>();
                double? power = Num(gpu, "power");
                if (power.HasValue) p2.Add("功耗 " + Math.Round(power.Value).ToString("0") + " W");
                double? fan = Num(gpu, "fan");
                if (fan.HasValue) p2.Add("风扇 " + Math.Round(fan.Value).ToString("0") + " %");
                _gpuPower.Text = string.Join(" · ", p2);
            }

            if (cpu == null)
            {
                _cpuVal.Text = "--";
                _cpuSub.Text = "";
            }
            else
            {
                double? u = Num(cpu, "usage");
                _cpuVal.Text = u.HasValue ? Math.Round(u.Value).ToString("0") + "%" : "--";
                double? cores = Num(cpu, "cores");
                _cpuSub.Text = cores.HasValue ? Math.Round(cores.Value).ToString("0") + " 线程" : "";
            }

            if (mem == null)
            {
                _memVal.Text = "--";
                _memSub.Text = "";
            }
            else
            {
                double? pct = Num(mem, "percent");
                _memVal.Text = pct.HasValue ? pct.Value.ToString("0.#") + "%" : "--";
                double? used = Num(mem, "used");
                double? total = Num(mem, "total");
                _memSub.Text = used.HasValue && total.HasValue
                    ? (used.Value / 1073741824.0).ToString("0.0") + " / " + (total.Value / 1073741824.0).ToString("0.0") + " GB"
                    : "";
            }

            UpdateBattery(battery ?? new List<object>());
        }

        private void UpdateBattery(List<object> battery)
        {
            string sig = "";
            foreach (var x in battery)
            {
                var d = x as Dictionary<string, object>;
                if (d == null) continue;
                sig += Str(d, "key") + "|" + Str(d, "name") + "|" + Str(d, "percent") + "|" + Str(d, "connected") + "|" + Str(d, "sleeping") + "|" + Str(d, "charging");
                var dp = d.ContainsKey("dpi") ? d["dpi"] as Dictionary<string, object> : null;
                if (dp != null) sig += "|dpi:" + Str(dp, "current");
                sig += ";";
            }
            if (sig == _batterySig) return;
            _batterySig = sig;

            _batteryPanel.Children.Clear();
            _empty.Visibility = Visibility.Collapsed;
            foreach (var kind in FixedKinds)
            {
                _batteryPanel.Children.Add(BuildBatteryRow(kind, PickDevice(battery, kind)));
            }
        }

        // 外设电量固定三行：鼠标 / 手柄 / 耳机（未检测到也占一行，显示未连接）
        private static readonly string[] FixedKinds = { "mouse", "gamepad", "headset" };

        private static Dictionary<string, object> PickDevice(List<object> battery, string kind)
        {
            Dictionary<string, object> best = null;
            int bestScore = -1;
            foreach (var x in battery)
            {
                var d = x as Dictionary<string, object>;
                if (d == null) continue;
                if (!string.Equals(Str(d, "kind"), kind, StringComparison.OrdinalIgnoreCase)) continue;
                int score = 0;
                if (Bool(d, "connected")) score += 8;
                if (!Bool(d, "sleeping")) score += 4;
                double? p = Num(d, "percent");
                if (p.HasValue && p.Value >= 0) score += 2;
                var dp = d.ContainsKey("dpi") ? d["dpi"] as Dictionary<string, object> : null;
                if (dp != null && Num(dp, "current").HasValue) score += 1;
                if (score > bestScore) { bestScore = score; best = d; }
            }
            return best;
        }

        private FrameworkElement BuildBatteryRow(string kind, Dictionary<string, object> d)
        {
            bool has = d != null;
            string name = has ? Str(d, "name") : "";
            if (string.IsNullOrEmpty(name)) name = KindLabel(kind);
            bool connected = has && Bool(d, "connected");
            bool sleeping = has && Bool(d, "sleeping");
            bool charging = has && Bool(d, "charging");
            double? pctD = has ? Num(d, "percent") : null;
            int pct = pctD.HasValue && pctD.Value >= 0 && pctD.Value <= 100 ? (int)Math.Round(pctD.Value) : -1;

            var row = new Grid { Margin = new Thickness(0, 7, 0, 0) };
            if (!connected) row.Opacity = 0.55;
            else if (sleeping) row.Opacity = 0.78;
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            // 外设图标（鼠标 / 手柄 / 耳机）：已连接彩色（警戒黄），未连接灰色
            var iconBox = new Border
            {
                Width = 26,
                Height = 26,
                Background = TagBg,
                BorderBrush = Theme.Line2,
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(0),
                VerticalAlignment = VerticalAlignment.Center,
                Child = MakeDeviceIcon(kind, connected ? Accent : Muted, 16)
            };
            Grid.SetColumn(iconBox, 0);
            row.Children.Add(iconBox);

            var nameStack = new StackPanel { Margin = new Thickness(8, 0, 4, 0), VerticalAlignment = VerticalAlignment.Center };
            nameStack.Children.Add(new TextBlock
            {
                Text = name,
                FontSize = 12.5,
                Foreground = connected ? TextBrush : Muted,
                TextTrimming = TextTrimming.CharacterEllipsis
            });
            if (kind == "mouse") nameStack.Children.Add(BuildDpiLine(d));
            Grid.SetColumn(nameStack, 1);
            row.Children.Add(nameStack);

            // 未连接不显示文字，状态列只留「休眠」；充电中改由右侧电量位显示
            string status = !has || !connected ? "" : sleeping ? "休眠" : "";
            if (status.Length > 0)
            {
                var st = new TextBlock
                {
                    Text = status,
                    FontSize = 10,
                    Foreground = Accent,
                    VerticalAlignment = VerticalAlignment.Center,
                    Margin = new Thickness(0, 0, 6, 0)
                };
                Grid.SetColumn(st, 2);
                row.Children.Add(st);
            }

            // 充电期间读数不更新（手柄只回 0xFF、鼠标电压被充电抬高），
            // 所以不画电量条也不显示百分比，用「闪电 + 充电中」占住原来的电量位（呼吸闪动表示正在充）
            if (charging)
            {
                var bolt = new Path
                {
                    Data = Geometry.Parse(ChargeIconPath),
                    Fill = Accent,
                    Stretch = Stretch.Uniform,
                    Width = 10,
                    Height = 14,
                    Margin = new Thickness(0, 0, 4, 0),
                    VerticalAlignment = VerticalAlignment.Center
                };
                bolt.BeginAnimation(OpacityProperty, new DoubleAnimation
                {
                    From = 1.0,
                    To = 0.25,
                    Duration = TimeSpan.FromMilliseconds(1000),
                    AutoReverse = true,
                    RepeatBehavior = RepeatBehavior.Forever
                });
                var slot = new StackPanel
                {
                    Orientation = Orientation.Horizontal,
                    HorizontalAlignment = HorizontalAlignment.Right,
                    VerticalAlignment = VerticalAlignment.Center
                };
                slot.Children.Add(bolt);
                slot.Children.Add(new TextBlock
                {
                    Text = "充电中",
                    FontSize = 12,
                    FontWeight = FontWeights.Bold,
                    Foreground = Accent,
                    VerticalAlignment = VerticalAlignment.Center
                });
                // 与电量条 + 百分比等宽，保持各行右缘对齐
                var holder = new Grid { Width = 102, VerticalAlignment = VerticalAlignment.Center };
                holder.Children.Add(slot);
                Grid.SetColumn(holder, 3);
                row.Children.Add(holder);
                return row;
            }

            // 电量配色：百分比渐变（≤20% 红 → 100% 蓝）
            Brush pctBrush = pct >= 0 ? PctBrush(pct) : TrackBrush;
            var right = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            var bar = new Border { Width = 56, Height = 6, Background = TrackBrush, BorderBrush = Theme.Line, BorderThickness = new Thickness(1), VerticalAlignment = VerticalAlignment.Center };
            var fill = new Border
            {
                Height = 4,
                HorizontalAlignment = HorizontalAlignment.Left,
                Background = pctBrush
            };
            fill.Width = pct < 0 ? 0 : Math.Max(0, Math.Min(54, 54.0 * pct / 100.0));
            bar.Child = fill;
            right.Children.Add(bar);

            var val = new TextBlock
            {
                Text = pct >= 0 ? pct + "%" : "--",
                FontFamily = Mono,
                FontSize = 12.5,
                FontWeight = FontWeights.Bold,
                Width = 40,
                TextAlignment = TextAlignment.Right,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(6, 0, 0, 0),
                Foreground = pct >= 0 ? pctBrush : Muted
            };
            right.Children.Add(val);
            Grid.SetColumn(right, 3);
            row.Children.Add(right);
            return row;
        }

        // 电量百分比 → 颜色：20% 及以下纯红，随电量升高按色相 0°→210° 过渡到蓝
        private static Brush PctBrush(int pct)
        {
            double t = (Math.Max(20, Math.Min(100, pct)) - 20) / 80.0;
            double h = 210.0 * t;
            double s = 0.80, v = 0.96;
            double c = v * s;
            double hp = h / 60.0;
            double x = c * (1 - Math.Abs(hp % 2 - 1));
            double r = 0, g = 0, b = 0;
            if (hp < 1) { r = c; g = x; }
            else if (hp < 2) { r = x; g = c; }
            else if (hp < 3) { g = c; b = x; }
            else if (hp < 4) { g = x; b = c; }
            else { r = x; b = c; }
            double m = v - c;
            var col = Color.FromRgb(
                (byte)Math.Round((r + m) * 255),
                (byte)Math.Round((g + m) * 255),
                (byte)Math.Round((b + m) * 255));
            return Theme.Brush(col);
        }

        // 鼠标行第二行：DPI 当前值 + ‹ › 两个箭头按支持档位切换（调用主窗口 POST /api/mouse/dpi）
        private FrameworkElement BuildDpiLine(Dictionary<string, object> d)
        {
            var line = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 3, 0, 0), VerticalAlignment = VerticalAlignment.Center };
            line.Children.Add(new TextBlock { Text = "DPI", FontFamily = Mono, FontSize = 9, Foreground = Muted, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 5, 0) });

            var dpi = d != null && d.ContainsKey("dpi") ? d["dpi"] as Dictionary<string, object> : null;
            double? curD = dpi != null ? Num(dpi, "current") : null;
            bool hasDpi = curD.HasValue && curD.Value > 0;
            if (!hasDpi)
            {
                line.Children.Add(new TextBlock { Text = "--", FontFamily = Mono, FontSize = 10, FontWeight = FontWeights.Bold, Foreground = Muted, VerticalAlignment = VerticalAlignment.Center });
                return line;
            }

            int cur = (int)Math.Round(curD.Value);
            var opts = new List<int>();
            if (dpi.ContainsKey("options"))
            {
                var raw = dpi["options"] as System.Collections.IEnumerable;
                if (raw != null && !(raw is string))
                {
                    foreach (var ov in raw)
                    {
                        int v;
                        if (int.TryParse(Convert.ToString(ov), out v) && v > 0 && !opts.Contains(v)) opts.Add(v);
                    }
                }
            }
            opts.Sort();
            int idx = opts.IndexOf(cur);
            if (idx < 0 && opts.Count > 0)
            {
                // 当前值不在档位表里：取最近的一档作为步进基准
                double bestDiff = double.MaxValue;
                for (int i = 0; i < opts.Count; i++)
                {
                    double diff = Math.Abs(opts[i] - cur);
                    if (diff < bestDiff) { bestDiff = diff; idx = i; }
                }
            }
            bool canAdjust = _setDpi != null && opts.Count > 1;
            string key = Str(d, "key");

            if (canAdjust) line.Children.Add(MakeDpiArrow("‹", idx > 0, () => _setDpi(key, opts[idx - 1])));

            line.Children.Add(new TextBlock
            {
                Text = cur.ToString("0"),
                FontFamily = Mono,
                FontSize = 10,
                FontWeight = FontWeights.Bold,
                Foreground = Accent,
                MinWidth = 34,
                TextAlignment = TextAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            });

            if (canAdjust) line.Children.Add(MakeDpiArrow("›", idx >= 0 && idx < opts.Count - 1, () => _setDpi(key, opts[idx + 1])));
            return line;
        }

        private static Border MakeDpiArrow(string glyph, bool enabled, Action onClick)
        {
            var b = new Border
            {
                Width = 16,
                Height = 16,
                Background = Theme.Panel2,
                BorderBrush = enabled ? Theme.Line2 : Theme.Line,
                BorderThickness = new Thickness(1),
                Margin = new Thickness(0, 0, 4, 0),
                Opacity = enabled ? 1 : 0.4,
                Child = new TextBlock
                {
                    Text = glyph,
                    FontFamily = Mono,
                    FontSize = 12,
                    FontWeight = FontWeights.Bold,
                    Foreground = enabled ? Accent : Theme.Faint,
                    HorizontalAlignment = HorizontalAlignment.Center,
                    VerticalAlignment = VerticalAlignment.Center,
                    Margin = new Thickness(0, -2, 0, 0)
                }
            };
            if (enabled)
            {
                b.Cursor = Cursors.Hand;
                b.MouseLeftButtonUp += (s, e) => { e.Handled = true; onClick(); };
            }
            return b;
        }

        // 图钉（Material pushpin 24×24，旋转 -40° 仿 📌 姿态）
        private const string PinPath = "M16 9V4h1c.55 0 1-.45 1-1s-.45-1-1-1H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3z";

        // 充电中占位图标（1024×1024 闪电，用户提供的线性图标）
        private const string ChargeIconPath = "M771.3 465.8 L256 1024 l150.1 -450.3 c1.7 -5.2 -2.1 -10.5 -7.6 -10.5 H253 c-46.5 0 -77.5 -48.1 -58.3 -90.5 L392.5 37.5 C402.9 14.7 425.7 0 450.8 0 h419.6 L672.5 346.4 c-3 5.3 0.8 12 6.9 12 h44.8 c55.8 0 84.9 66.4 47.1 107.4 z";

        // 鼠标（1024×1024 多路径，浏览器端同款线性套件图标）
        private static readonly string[] MouseIcon =
        {
            "M533.521017 1024h-43.042034A330.322581 330.322581 0 0 1 160.156403 693.677419V260.254154A260.254154 260.254154 0 0 1 420.410557 0h183.178886a260.254154 260.254154 0 0 1 260.254154 260.254154v433.423265a330.322581 330.322581 0 0 1-330.32258 330.322581zM420.410557 80.078201c-99.096774 0-180.175953 81.079179-180.175953 180.175953v433.423265c0 138.134897 112.109482 250.244379 250.244379 250.24438h43.042034c138.134897 0 250.244379-112.109482 250.244379-250.24438V260.254154c0-99.096774-81.079179-180.175953-180.175953-180.175953z",
            "M521.509286 483.472141h-19.018572a100.097752 100.097752 0 0 1-100.097752-100.097752V236.230694a100.097752 100.097752 0 0 1 100.097752-100.097752h19.018572a100.097752 100.097752 0 0 1 100.097752 100.097752v147.143695a100.097752 100.097752 0 0 1-100.097752 100.097752z m-19.018572-267.260997a20.01955 20.01955 0 0 0-20.019551 20.01955v147.143695a20.01955 20.01955 0 0 0 20.019551 20.01955h19.018572a20.01955 20.01955 0 0 0 20.019551-20.01955V236.230694a20.01955 20.01955 0 0 0-20.019551-20.01955z",
            "M512.500489 201.196481a40.039101 40.039101 0 0 1-40.039101-40.039101V69.067449a40.039101 40.039101 0 0 1 80.078201 0v92.089931a40.039101 40.039101 0 0 1-40.0391 40.039101zM424.414467 414.404692H215.210166a40.039101 40.039101 0 0 1 0-80.078201h209.204301a40.039101 40.039101 0 0 1 0 80.078201zM806.787879 414.404692H597.583578a40.039101 40.039101 0 0 1 0-80.078201h209.204301a40.039101 40.039101 0 0 1 0 80.078201z"
        };

        private static readonly string[] GamepadIcon =
        {
            "M356.05 632.019H668.1c33.004 0 61.809 22.503 69.91 54.608l5.401 21.454c10.052 39.906 45.907 67.96 87.014 67.96 49.507 0 89.714-40.206 89.714-89.714v-4.2c0-5.251-0.45-10.652-1.35-15.903L869.73 379.979c-9.302-54.008-41.707-90.614-81.913-100.665-63.61-15.903-156.174-31.355-275.743-31.355-119.569 0-212.283 15.452-275.593 31.355-40.356 10.051-72.761 46.657-82.063 100.665l-49.058 286.245a93.51 93.51 0 0 0-1.35 15.903v4.2c0 49.508 40.207 89.714 89.714 89.714 41.107 0 77.112-28.054 87.014-67.96l5.4-21.454c8.102-32.105 36.906-54.608 69.912-54.608z m317.45 93.464l-5.4-21.453H356.05l-5.4 21.453c-18.003 72.012-82.663 122.57-156.925 122.57C104.461 848.052 32 775.59 32 686.326v-4.2c0-9.452 0.75-18.753 2.4-28.055l49.058-286.395c12.902-75.311 61.36-139.821 135.471-158.274 68.86-17.103 167.426-33.455 293.146-33.455 125.72 0 224.285 16.352 292.996 33.455 74.111 18.453 122.569 82.963 135.47 158.274L989.6 654.072c1.65 9.302 2.4 18.603 2.4 28.055v4.2c0.15 89.264-72.31 161.725-161.574 161.725-74.262 0-138.922-50.557-156.925-122.569zM380.054 379.98v48.008h48.008a35.92 35.92 0 0 1 36.005 36.006 35.92 35.92 0 0 1-36.005 36.005h-48.008v48.008a35.92 35.92 0 0 1-36.005 36.005 35.92 35.92 0 0 1-36.006-36.005v-48.008h-48.007a35.92 35.92 0 0 1-36.006-36.005 35.92 35.92 0 0 1 36.006-36.006h48.007v-48.008a35.92 35.92 0 0 1 36.006-36.005 35.92 35.92 0 0 1 36.005 36.005z m252.04 108.017c26.513 0 48.007 21.494 48.007 48.008 0 26.514-21.494 48.007-48.007 48.007-26.514 0-48.008-21.493-48.008-48.007s21.494-48.008 48.008-48.008z m48.007-96.015c0-26.514 21.494-48.007 48.008-48.007 26.513 0 48.007 21.493 48.007 48.007s-21.494 48.008-48.007 48.008c-26.514 0-48.008-21.494-48.008-48.008z"
        };

        private static readonly string[] HeadsetIcon =
        {
            "M920.8 600.5V491c0-55.7-11-109.8-32.7-160.9-20.9-49.3-50.9-93.6-88.9-131.6-38.1-38.1-82.4-68-131.6-88.9-51.1-21.7-105.2-32.7-160.9-32.7s-109.8 11-160.9 32.7c-49.3 20.9-93.6 50.9-131.6 88.9-38.1 38.1-68 82.4-88.9 131.6-21.9 51.1-32.9 105.2-32.9 160.9v109.5c-21.7 33.2-33.2 73.2-33.2 115.6 0 42.6 11.6 82.7 33.4 116 17.8 27.2 41.7 47.9 68.5 59.8 9.6 32.2 39.5 55.7 74.7 55.7H265c43 0 78-35 78-78v-307c0-43-35-78-78-78h-29.2c-35.2 0-65.1 23.5-74.7 55.7-4.3 1.9-8.6 4.1-12.8 6.5V491c0-48.1 9.5-94.9 28.2-139 18.1-42.6 44-81 77-113.9 33-33 71.3-58.9 113.9-77 44.1-18.7 90.9-28.2 139-28.2 48.1 0 94.9 9.5 139 28.2 42.6 18.1 81 44 113.9 77 33 33 58.9 71.3 77 113.9 18.7 44.1 28.2 90.9 28.2 139v55.8c-4.2-2.4-8.4-4.6-12.8-6.5-9.6-32.2-39.5-55.7-74.7-55.7h-29.2c-43 0-78 35-78 78v307c0 43 35 78 78 78H777c35.2 0 65.1-23.5 74.7-55.7 26.8-12 50.7-32.7 68.5-59.8 21.9-33.3 33.4-73.4 33.4-116 0.4-42.4-11.1-82.3-32.8-115.6z"
        };

        private static FrameworkElement MakeDeviceIcon(string kind, Brush fill, double size)
        {
            string[] data;
            switch (kind)
            {
                case "mouse": data = MouseIcon; break;
                case "gamepad": data = GamepadIcon; break;
                default: data = HeadsetIcon; break;
            }
            var canvas = new Canvas { Width = 1024, Height = 1024 };
            foreach (var p in data)
            {
                canvas.Children.Add(new Path { Data = Geometry.Parse(p), Fill = fill });
            }
            return new Viewbox { Width = size, Height = size, Stretch = Stretch.Uniform, Child = canvas };
        }

        private static string KindLabel(string kind)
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

        private static string Str(Dictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v != null ? Convert.ToString(v) : "";
        }

        private static bool Bool(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return false;
            try { return Convert.ToBoolean(v); } catch { return false; }
        }

        private static double? Num(Dictionary<string, object> d, string key)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return null;
            double x;
            if (double.TryParse(Convert.ToString(v, CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out x)) return x;
            return null;
        }
    }
}
