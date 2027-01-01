using System;
using System.Collections.Generic;
using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace IpadSecondScreen
{
    // 托盘弹出的轻量实时监控面板：GPU / CPU / 内存 / 外设电量，数据来自 /api/status 的 stats。
    internal class MonitorPanelWindow : Window
    {
        private static readonly Brush Muted = new SolidColorBrush(Color.FromRgb(0x64, 0x74, 0x8B));
        private static readonly Brush TextBrush = new SolidColorBrush(Color.FromRgb(0x1F, 0x29, 0x37));
        private static readonly Brush OkBrush = new SolidColorBrush(Color.FromRgb(0x18, 0x96, 0x5A));
        private static readonly Brush WarnBrush = new SolidColorBrush(Color.FromRgb(0xD9, 0x77, 0x06));
        private static readonly Brush DangerBrush = new SolidColorBrush(Color.FromRgb(0xDC, 0x26, 0x26));
        private static readonly Brush TrackBrush = new SolidColorBrush(Color.FromRgb(0xE2, 0xE8, 0xF0));
        private static readonly Brush TagBg = new SolidColorBrush(Color.FromRgb(0xEE, 0xF2, 0xF8));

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

        private string _batterySig = null;
        private bool _autoPos = true;
        private bool _settingPos;
        private bool _positionedOnce;

        public MonitorPanelWindow()
        {
            Title = "iPadConsole 实时监控";
            Width = 326;
            SizeToContent = SizeToContent.Height;
            ResizeMode = ResizeMode.NoResize;
            ShowInTaskbar = false;
            Topmost = true;
            Background = new SolidColorBrush(Color.FromRgb(0xF4, 0xF6, 0xFA));
            FontFamily = new FontFamily("Microsoft YaHei UI");
            FontSize = 13;
            Foreground = TextBrush;
            WindowStartupLocation = WindowStartupLocation.Manual;

            var root = new StackPanel { Margin = new Thickness(12, 12, 12, 10) };
            Content = root;

            // GPU 主卡
            var gpuCard = MakeCard(12, 12, 12, 12);
            var gpuStack = new StackPanel();
            gpuCard.Child = gpuStack;
            var head = new Grid();
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            _gpuName = new TextBlock { Text = "GPU", Foreground = Muted, FontSize = 12, TextTrimming = TextTrimming.CharacterEllipsis };
            Grid.SetColumn(_gpuName, 0);
            head.Children.Add(_gpuName);
            _updated = new TextBlock { Text = "", Foreground = Muted, FontSize = 11, HorizontalAlignment = HorizontalAlignment.Right };
            Grid.SetColumn(_updated, 1);
            head.Children.Add(_updated);
            gpuStack.Children.Add(head);

            var body = new Grid { Margin = new Thickness(0, 2, 0, 0) };
            body.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            body.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var tempWrap = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Bottom };
            _gpuTemp = new TextBlock { Text = "--", FontSize = 40, FontWeight = FontWeights.SemiBold, Foreground = TextBrush, VerticalAlignment = VerticalAlignment.Bottom };
            var gpuUnit = new TextBlock { Text = "°C", FontSize = 14, Foreground = Muted, Margin = new Thickness(2, 0, 0, 8), VerticalAlignment = VerticalAlignment.Bottom };
            tempWrap.Children.Add(_gpuTemp);
            tempWrap.Children.Add(gpuUnit);
            Grid.SetColumn(tempWrap, 0);
            body.Children.Add(tempWrap);

            var detail = new StackPanel { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(8, 0, 0, 0) };
            _gpuDetail = new TextBlock { Text = "", FontSize = 12, Foreground = TextBrush, HorizontalAlignment = HorizontalAlignment.Right, TextAlignment = TextAlignment.Right, TextWrapping = TextWrapping.Wrap };
            _gpuPower = new TextBlock { Text = "", FontSize = 11.5, Foreground = Muted, HorizontalAlignment = HorizontalAlignment.Right, TextAlignment = TextAlignment.Right, Margin = new Thickness(0, 3, 0, 0), TextWrapping = TextWrapping.Wrap };
            detail.Children.Add(_gpuDetail);
            detail.Children.Add(_gpuPower);
            Grid.SetColumn(detail, 1);
            body.Children.Add(detail);
            gpuStack.Children.Add(body);
            root.Children.Add(gpuCard);

            // CPU / 内存 两张小卡
            var duo = new Grid { Margin = new Thickness(0, 0, 0, 10) };
            duo.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            duo.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(10) });
            duo.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

            var cpuCard = MakeCard(10, 10, 10, 10);
            var cpuStack = new StackPanel();
            cpuCard.Child = cpuStack;
            cpuStack.Children.Add(new TextBlock { Text = "CPU 占用", Foreground = Muted, FontSize = 11.5 });
            _cpuVal = new TextBlock { Text = "--", FontSize = 24, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 2, 0, 0) };
            cpuStack.Children.Add(_cpuVal);
            _cpuSub = new TextBlock { Text = "", Foreground = Muted, FontSize = 11, TextTrimming = TextTrimming.CharacterEllipsis };
            cpuStack.Children.Add(_cpuSub);
            Grid.SetColumn(cpuCard, 0);
            duo.Children.Add(cpuCard);

            var memCard = MakeCard(10, 10, 10, 10);
            var memStack = new StackPanel();
            memCard.Child = memStack;
            memStack.Children.Add(new TextBlock { Text = "内存占用", Foreground = Muted, FontSize = 11.5 });
            _memVal = new TextBlock { Text = "--", FontSize = 24, FontWeight = FontWeights.SemiBold, Margin = new Thickness(0, 2, 0, 0) };
            memStack.Children.Add(_memVal);
            _memSub = new TextBlock { Text = "", Foreground = Muted, FontSize = 11 };
            memStack.Children.Add(_memSub);
            Grid.SetColumn(memCard, 2);
            duo.Children.Add(memCard);
            root.Children.Add(duo);

            // 外设电量卡
            var batCard = MakeCard(12, 10, 12, 10);
            var batStack = new StackPanel();
            batCard.Child = batStack;
            batStack.Children.Add(new TextBlock { Text = "外设电量", Foreground = Muted, FontSize = 11.5 });
            _empty = new TextBlock { Text = "等待数据…", Foreground = Muted, FontSize = 12, Margin = new Thickness(0, 6, 0, 0), TextWrapping = TextWrapping.Wrap };
            _batteryPanel = new StackPanel();
            batStack.Children.Add(_empty);
            batStack.Children.Add(_batteryPanel);
            root.Children.Add(batCard);

            root.Children.Add(new TextBlock
            {
                Text = "数据来自本机服务 · 每秒刷新 · 右键托盘可隐藏",
                Foreground = new SolidColorBrush(Color.FromRgb(0x94, 0xA3, 0xB8)),
                FontSize = 10.5,
                HorizontalAlignment = HorizontalAlignment.Center,
                Margin = new Thickness(0, 2, 0, 0)
            });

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
        }

        private void ResetPosition()
        {
            if (double.IsNaN(ActualWidth) || ActualWidth <= 0) return;
            var wa = SystemParameters.WorkArea;
            _settingPos = true;
            try
            {
                Left = wa.Right - ActualWidth - 14;
                Top = wa.Bottom - Math.Max(ActualHeight, 100) - 14;
                _positionedOnce = true;
            }
            finally { _settingPos = false; }
        }

        private static Border MakeCard(double l, double t, double r, double b)
        {
            return new Border
            {
                Background = Brushes.White,
                BorderBrush = new SolidColorBrush(Color.FromRgb(0xE3, 0xE8, 0xF0)),
                BorderThickness = new Thickness(1),
                CornerRadius = new CornerRadius(10),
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
                if (fan.HasValue) p2.Add("风扇 " + Math.Round(fan.Value).ToString("0") + " RPM");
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
                sig += Str(d, "key") + "|" + Str(d, "name") + "|" + Str(d, "percent") + "|" + Str(d, "connected") + "|" + Str(d, "sleeping") + "|" + Str(d, "charging") + ";";
            }
            if (sig == _batterySig) return;
            _batterySig = sig;

            _batteryPanel.Children.Clear();
            if (battery.Count == 0)
            {
                _empty.Visibility = Visibility.Visible;
                _empty.Text = "未启用外设（在控制台「监控设备」页勾选要显示的外设）";
                return;
            }
            _empty.Visibility = Visibility.Collapsed;
            foreach (var x in battery)
            {
                var d = x as Dictionary<string, object>;
                if (d == null) continue;
                _batteryPanel.Children.Add(BuildBatteryRow(d));
            }
        }

        private FrameworkElement BuildBatteryRow(Dictionary<string, object> d)
        {
            string name = Str(d, "name");
            if (string.IsNullOrEmpty(name)) name = "未知设备";
            string kind = Str(d, "kind");
            bool connected = Bool(d, "connected");
            bool sleeping = Bool(d, "sleeping");
            bool charging = Bool(d, "charging");
            double? pctD = Num(d, "percent");
            int pct = pctD.HasValue && pctD.Value >= 0 && pctD.Value <= 100 ? (int)Math.Round(pctD.Value) : -1;

            var row = new Grid { Margin = new Thickness(0, 6, 0, 0) };
            if (!connected) row.Opacity = 0.55;
            else if (sleeping) row.Opacity = 0.78;
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            var tag = new Border
            {
                Background = TagBg,
                CornerRadius = new CornerRadius(5),
                Padding = new Thickness(6, 1, 6, 1),
                VerticalAlignment = VerticalAlignment.Center,
                Child = new TextBlock { Text = KindLabel(kind), FontSize = 10, Foreground = Muted }
            };
            Grid.SetColumn(tag, 0);
            row.Children.Add(tag);

            var nm = new TextBlock
            {
                Text = name,
                FontSize = 12.5,
                Margin = new Thickness(7, 0, 4, 0),
                VerticalAlignment = VerticalAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis
            };
            Grid.SetColumn(nm, 1);
            row.Children.Add(nm);

            string status = charging ? "充电中" : sleeping ? "休眠" : !connected ? "未连接" : "";
            if (status.Length > 0)
            {
                var st = new TextBlock
                {
                    Text = status,
                    FontSize = 10,
                    Foreground = charging ? OkBrush : Muted,
                    VerticalAlignment = VerticalAlignment.Center,
                    Margin = new Thickness(0, 0, 6, 0)
                };
                Grid.SetColumn(st, 2);
                row.Children.Add(st);
            }

            var right = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            var bar = new Border { Width = 56, Height = 5, Background = TrackBrush, CornerRadius = new CornerRadius(3), VerticalAlignment = VerticalAlignment.Center };
            var fill = new Border
            {
                Height = 5,
                CornerRadius = new CornerRadius(3),
                HorizontalAlignment = HorizontalAlignment.Left,
                Background = pct >= 0 ? (pct <= 20 ? DangerBrush : pct <= 40 ? WarnBrush : OkBrush) : TrackBrush
            };
            fill.Width = pct < 0 ? 0 : Math.Max(0, Math.Min(56, 56.0 * pct / 100.0));
            bar.Child = fill;
            right.Children.Add(bar);

            var val = new TextBlock
            {
                Text = pct >= 0 ? pct + "%" : "--",
                FontSize = 12.5,
                FontWeight = FontWeights.SemiBold,
                Width = 38,
                TextAlignment = TextAlignment.Right,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(6, 0, 0, 0),
                Foreground = pct >= 0 && pct <= 20 ? DangerBrush : TextBrush
            };
            right.Children.Add(val);
            Grid.SetColumn(right, 3);
            row.Children.Add(right);
            return row;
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
