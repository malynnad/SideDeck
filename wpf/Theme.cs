using System.Windows.Media;

namespace SideDeck
{
    // 墨色工业终端主题：与 PWA 端 public/style.css 共用同一套色板（墨底 / 纸白 / 警戒黄）
    internal static class Theme
    {
        public static readonly Color BgColor = Color.FromRgb(0x14, 0x16, 0x17);
        public static readonly Color PanelColor = Color.FromRgb(0x1A, 0x1E, 0x1F);
        public static readonly Color Panel2Color = Color.FromRgb(0x22, 0x27, 0x28);
        public static readonly Color WellColor = Color.FromRgb(0x0F, 0x13, 0x14);
        public static readonly Color BarColor = Color.FromRgb(0x17, 0x1B, 0x1C);
        public static readonly Color LineColor = Color.FromRgb(0x2E, 0x33, 0x34);
        public static readonly Color Line2Color = Color.FromRgb(0x3F, 0x45, 0x47);
        public static readonly Color PaperColor = Color.FromRgb(0xED, 0xEF, 0xE6);
        public static readonly Color Paper2Color = Color.FromRgb(0xC9, 0xCF, 0xC6);
        public static readonly Color MutedColor = Color.FromRgb(0x8C, 0x92, 0x8C);
        public static readonly Color FaintColor = Color.FromRgb(0x66, 0x6C, 0x67);
        public static readonly Color AccentColor = Color.FromRgb(0xE4, 0xF2, 0x4B);
        public static readonly Color AccentHoverColor = Color.FromRgb(0xEF, 0xFB, 0x62);
        public static readonly Color AccentDimColor = Color.FromRgb(0x38, 0x3D, 0x1E);
        public static readonly Color InkColor = Color.FromRgb(0x14, 0x16, 0x17);
        public static readonly Color OkColor = Color.FromRgb(0xC8, 0xE8, 0x6A);
        public static readonly Color WarnColor = Color.FromRgb(0xF2, 0xAE, 0x3C);
        public static readonly Color DangerColor = Color.FromRgb(0xFF, 0x5E, 0x4D);

        public static readonly SolidColorBrush Bg = Brush(BgColor);
        public static readonly SolidColorBrush Panel = Brush(PanelColor);
        public static readonly SolidColorBrush Panel2 = Brush(Panel2Color);
        public static readonly SolidColorBrush Well = Brush(WellColor);
        public static readonly SolidColorBrush Line = Brush(LineColor);
        public static readonly SolidColorBrush Line2 = Brush(Line2Color);
        public static readonly SolidColorBrush Paper = Brush(PaperColor);
        public static readonly SolidColorBrush Paper2 = Brush(Paper2Color);
        public static readonly SolidColorBrush Muted = Brush(MutedColor);
        public static readonly SolidColorBrush Faint = Brush(FaintColor);
        public static readonly SolidColorBrush Accent = Brush(AccentColor);
        public static readonly SolidColorBrush Ink = Brush(InkColor);
        public static readonly SolidColorBrush Ok = Brush(OkColor);
        public static readonly SolidColorBrush Warn = Brush(WarnColor);
        public static readonly SolidColorBrush Danger = Brush(DangerColor);

        public static SolidColorBrush Brush(Color c)
        {
            var b = new SolidColorBrush(c);
            b.Freeze();
            return b;
        }
    }
}
