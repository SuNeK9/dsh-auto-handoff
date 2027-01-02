using System;
using System.Globalization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace QualityIsland
{
    internal static class Art
    {
        internal static readonly Brush White = Solid("#FBFCFF"), Secondary = Solid("#C3C9D5");
        internal static readonly Brush Green = Solid("#36DF8B"), Coral = Solid("#FF666B"),
            Blue = Solid("#55BCFF"), Violet = Solid("#B49AFF"), Amber = Solid("#FFB84C");
        internal static readonly Typeface Font = new Typeface("Segoe UI Semibold");
        static readonly Typeface Chinese = new Typeface("Microsoft YaHei UI");
        internal static Color ColorOf(string hex) { return (Color)ColorConverter.ConvertFromString(hex); }
        internal static SolidColorBrush Solid(string hex)
        {
            var b = new SolidColorBrush(ColorOf(hex)); b.Freeze(); return b;
        }
        internal static LinearGradientBrush Vertical(params string[] colors)
        {
            var b = new LinearGradientBrush { StartPoint = new Point(.5, 0), EndPoint = new Point(.5, 1) };
            for (int i = 0; i < colors.Length; ++i)
                b.GradientStops.Add(new GradientStop(ColorOf(colors[i]), i / (colors.Length - 1.0)));
            b.Freeze(); return b;
        }
        internal static Pen Line(Brush brush, double size)
        {
            var p = new Pen(brush, size) { StartLineCap = PenLineCap.Round, EndLineCap = PenLineCap.Round,
                LineJoin = PenLineJoin.Round };
            p.Freeze(); return p;
        }
        internal static FormattedText Text(string s, double size, Brush brush, bool chinese = false)
        {
            return new FormattedText(s, CultureInfo.InvariantCulture, FlowDirection.LeftToRight,
                chinese ? Chinese : Font, size, brush, 1);
        }
        internal static void Center(DrawingContext dc, FormattedText t, double x, double y)
        {
            dc.DrawText(t, new Point(x - t.Width / 2, y - t.Height / 2));
        }
        // Retain glyph runs, not bitmaps. WPF still rasterizes them at the actual
        // scale/DPI; scrolling and opacity remain independent per digit.
        internal sealed class Run
        {
            readonly FormattedText text;
            DrawingGroup ink;
            double lastX = double.NaN, lastY;
            internal double Width { get { return text.Width; } }
            internal Run(string value, double size, Brush brush, bool chinese = false)
            {
                text = Text(value, size, brush, chinese);
            }
            internal void Draw(DrawingContext dc, double x, double y)
            {
                // Moving glyphs must keep their absolute origins: translating a
                // pre-shaped run can round its antialiased edges differently.
                if (x != lastX || y != lastY)
                {
                    lastX = x; lastY = y; ink = null;
                    Center(dc, text, x, y);
                    return;
                }
                if (ink == null)
                {
                    ink = new DrawingGroup();
                    using (var cache = ink.Open()) Center(cache, text, x, y);
                    ink.Freeze();
                }
                dc.DrawDrawing(ink);
            }
        }
        internal static void Center(DrawingContext dc, Run run, double x, double y) { run.Draw(dc, x, y); }
        internal static double Limit(double x) { return Math.Min(1, Math.Max(0, x)); }
        internal static double Smooth(double x) { x = Limit(x); return x * x * (3 - 2 * x); }

        internal const double FaceWidth = 892, FooterLeft = 140, FooterWidth = FaceWidth - FooterLeft - 60;
        internal static readonly double[] Columns = { 230, 378, 502, 646, 802 };
        static readonly string[] Titles = { "合格 / 已判", "未通过", "判定中", "实时 / 最高 / 上限", "总消费" };
        internal static readonly Brush Gold = Solid("#FFD05A");
        static readonly Brush[] Tints = { Green, Coral, Blue, Violet, Gold };
        static readonly string[] Marks = {
            "M -3.8,0 L -1.1,2.8 4.2,-2.9",
            "M -2.9,-2.9 L 2.9,2.9 M -2.9,2.9 L 2.9,-2.9",
            "M 0,-4.5 L 0,0 3.3,2.1",
            "M -8.6,-3.5 L 0,-8.3 8.6,-3.5 0,1 Z M -8.6,1 L 0,5.4 8.6,1 M -8.6,5.1 L 0,9.5 8.6,5.1",
            "M 2.6,-3.2 C 1.2,-4.5 -2.8,-4.3 -2.8,-2 C -2.8,.6 2.8,-.6 2.8,2 C 2.8,4.3 -1.2,4.5 -2.6,3.2 M 0,-5.2 V 5.2"
        };

        internal static void Labels(DrawingContext dc)
        {
            var divider = Vertical("#0EFFFFFF", "#30FFFFFF", "#0EFFFFFF");
            foreach (double x in new[] { 316.0, 440, 564, 728 })
                dc.DrawRectangle(divider, null, new Rect(x, 36, 1, 76));
            for (int i = 0; i < Titles.Length; i++)
            {
                var title = Text(Titles[i], 16, Solid("#D1D2D8"), true);
                double x = Columns[i];
                Center(dc, title, x + 13, 47);
                dc.PushTransform(new TranslateTransform(x - title.Width / 2 - 4, 47));
                var pen = Line(Tints[i], 1.85);
                if (i != 3) dc.DrawEllipse(null, pen, new Point(), 8.4, 8.4);
                dc.DrawGeometry(null, i == 4 ? Line(Gold, 1.45) : pen, Geometry.Parse(Marks[i]));
                dc.Pop();
            }
        }
    }

    // Align from the units column. Only the digits that changed move, including when
    // a carry adds a new leading digit. Each part of a ratio can move independently.
    internal sealed class Roller
    {
        const string Dash = "—";
        readonly Art.Run[] glyphs = new Art.Run[12];
        readonly Brush brush;
        readonly double size;
        readonly bool percent, currency;
        static readonly Art.Run Dollar = new Art.Run("$", 32, Art.Gold);
        string from = Dash, to = Dash;
        double start = -10, digitGap, span;
        int direction, changes;

        internal Roller(double fontSize, Brush brush, bool percent = false, bool currency = false)
        {
            this.size = fontSize;
            this.percent = percent;
            this.currency = currency;
            this.brush = brush;
        }
        // Keep all Int64 digits, including totals beyond the precision of a double.
        internal double SetCounter(long? value, double time)
        {
            string suffix = currency ? "$" : "";
            return Set(value.HasValue ? value.Value.ToString(CultureInfo.InvariantCulture) + suffix : Dash, time);
        }
        internal double Set(double? value, double time)
        {
            return Set(value.HasValue ? value.Value.ToString(percent ? "0.0" : "0", CultureInfo.InvariantCulture) : Dash, time);
        }
        // Return the next field's start time, consuming no delay for unchanged values.
        double Set(string next, double time)
        {
            if (next == to) return time;
            // All counters are non-negative with a fixed number of fractional places.
            bool smaller = next.Length < to.Length || (next.Length == to.Length && string.CompareOrdinal(next, to) < 0);
            direction = to != Dash && next != Dash && smaller ? -1 : 1;
            from = to; to = next; start = time;
            changes = 0;
            for (int i = 0; i < Math.Max(from.Length, to.Length); ++i)
                if (At(from, i) != At(to, i)) changes++;
            digitGap = changes <= 1 ? 0 : Math.Min(from == Dash ? .028 : .055, .12 / (changes - 1));
            span = (changes - 1) * digitGap;
            return time + span + (from == Dash ? .035 : .065);
        }
        internal bool Moving(double t) { return t - start < .53 + span; }
        Art.Run Glyph(char c)
        {
            if (c == '$') return Dollar;
            int i = c == '—' ? 11 : c == '.' ? 10 : c - '0';
            return glyphs[i] ?? (glyphs[i] = new Art.Run(c.ToString(), size, brush));
        }
        double Measure(string s)
        {
            double w = 0;
            foreach (char c in s) w += Glyph(c).Width;
            return w;
        }
        internal double Width(double t)
        {
            double end = Measure(to);
            return Moving(t) ? end + (Measure(from) - end) * (1 - Art.Smooth((t - start) / .52)) : end;
        }
        static char At(string s, int i) { return i < s.Length ? s[s.Length - i - 1] : '\0'; }
        double CellWidth(char a, char b, double t)
        {
            double width = Glyph(b == '\0' ? a : b).Width;
            if (a != b && a != '\0' && b != '\0') width += (Glyph(a).Width - width) * (1 - Art.Smooth((t - start) / .52));
            return width;
        }
        // Reserve incoming and departing leading digits too. They can exceed
        // the interpolated width while a neighbour is rolling independently.
        internal double OccupiedWidth(double t)
        {
            if (t <= start) return Measure(from);
            if (!Moving(t)) return Measure(to);
            double width = 0;
            for (int i = 0; i < Math.Max(from.Length, to.Length); i++)
                width += CellWidth(At(from, i), At(to, i), t);
            return width;
        }
        void DrawDigit(DrawingContext dc, char c, double x, double y, double opacity)
        {
            if (c == '\0' || opacity <= .001) return;
            if (opacity < 1) dc.PushOpacity(opacity);
            Art.Center(dc, Glyph(c), x, y);
            if (opacity < 1) dc.Pop();
        }
        internal void Draw(DrawingContext dc, double right, double y, double t)
        {
            bool moving = Moving(t) && t > start;
            string text = t <= start ? from : to;
            if (moving) dc.PushClip(new RectangleGeometry(new Rect(right - 400, y - size * .59, 500, size * 1.18)));
            int count = moving ? Math.Max(from.Length, to.Length) : text.Length;
            int remaining = changes;
            for (int i = 0; i < count; i++)
            {
                char b = At(text, i), a = moving ? At(from, i) : b;
                double width = CellWidth(a, b, t);
                double x = right - width / 2;
                if (a == b) DrawDigit(dc, b, x, y, 1);
                else
                {
                    double p = Art.Smooth((t - start - --remaining * digitGap) / .49);
                    double step = direction * size * .94;
                    DrawDigit(dc, a, x, y - step * p, 1 - p);
                    DrawDigit(dc, b, x, y + step * (1 - p), p);
                }
                right -= width;
            }
            if (moving) dc.Pop();
        }
    }

    internal sealed class PassForecast
    {
        static readonly Brush Mint = Art.Solid("#80E8BE");
        internal const double Width = 248;
        static readonly Art.Run Lead = new Art.Run("升至", 16, Mint, true);
        static readonly Art.Run Middle = new Art.Run("%  预计需连过", 16, Mint, true);
        static readonly Art.Run End = new Art.Run("个", 16, Mint, true);
        static readonly Art.Run Full = new Art.Run("合格率已达 100.0%", 16, Mint, true);
        readonly Roller target = new Roller(18, Mint, true), count = new Roller(19, Art.White);
        long? needed;

        // The ball rounds to tenths of a percent. For 91.8 -> 91.9, the first
        // qualifying ratio is 91.85%. Each new pass increments BOTH totals.
        internal static long PassesNeeded(int passed, int judged, int currentTenths)
        {
            if (currentTenths >= 1000) return 0;
            long threshold = currentTenths * 2L + 1;
            long gap = threshold * judged - 2000L * passed;
            long gain = 2000 - threshold;
            return Math.Max(1L, (gap + gain - 1) / gain);
        }
        internal void Set(Sample sample, double t)
        {
            if (!sample.passed.HasValue || !sample.judged.HasValue || sample.judged <= 0 || !sample.pass_rate_pct.HasValue)
            {
                needed = null;
                return;
            }
            int tenths = (int)Math.Round(sample.pass_rate_pct.Value * 10, MidpointRounding.AwayFromZero);
            needed = PassesNeeded(sample.passed.Value, sample.judged.Value, tenths);
            if (needed == 0) return;
            t = target.Set((tenths + 1) / 10.0, t);
            count.Set(needed.Value, t);
        }
        internal bool Available { get { return needed.HasValue; } }
        internal bool Moving(double t) { return target.Moving(t) || count.Moving(t); }
        internal void Draw(DrawingContext dc, double x, double y, double t)
        {
            if (needed == 0) { Art.Center(dc, Full, x, y); return; }
            double a = target.Width(t), b = count.Width(t);
            double w = Lead.Width + a + Middle.Width + b + End.Width + 12;
            double scale = Math.Min(1, Width / w);
            dc.PushTransform(new ScaleTransform(scale, scale, x, y));
            double left = x - w / 2;
            Art.Center(dc, Lead, left + Lead.Width / 2, y);
            left += Lead.Width + 4 + a;
            target.Draw(dc, left, y, t);
            Art.Center(dc, Middle, left + Middle.Width / 2, y);
            left += Middle.Width + 4 + b;
            count.Draw(dc, left, y, t);
            Art.Center(dc, End, left + 4 + End.Width / 2, y);
            dc.Pop();
        }
    }

    internal sealed class TierDisplay : Canvas
    {
        static readonly Brush Purple = Art.Solid("#BC8CFF"), Sky = Art.Solid("#65CDFF"), Mint = Art.Solid("#61E4AF");
        static readonly Brush Track = Art.Solid("#3CFFFFFF"), Ink = Art.Solid("#14192A");
        static readonly Brush Gloss = Art.Vertical("#77FFFFFF", "#00FFFFFF", "#20000000");
        static readonly Pen Edge = Art.Line(Art.Solid("#E6182030"), 2.5);
        static readonly Rect SingleBadge = new Rect(99, 14, 34, 34), DualBadge = new Rect(87, 13, 58, 28);
        static readonly Rect BrainBounds = new Rect(96, 100, 42, 42 * 31.0 / 32);
        static readonly Point RateBadge = new Point(117, 115.5);
        static readonly ImageSource Brain = LoadBrain();
        static readonly Brush RateInk = Art.Solid("#230F24");
        static readonly Pen RateHalo = Art.Line(Art.Solid("#FFF4F7"), 2.8);
        static readonly Geometry RateArrow = Geometry.Parse("M127.5,127 H132.5 V133 H137 L130,141 123,133 H127.5 Z");
        static readonly Pen RateArrowEdge = Art.Line(RateInk, 3);
        internal static readonly Rect Bar = new Rect(Art.FooterLeft, 129, Art.FooterWidth, 6);

        static ImageSource LoadBrain()
        {
            using (var png = typeof(TierDisplay).Assembly.GetManifestResourceStream("QualityIsland.Brain.png"))
            {
                var image = System.Windows.Media.Imaging.BitmapFrame.Create(png,
                    System.Windows.Media.Imaging.BitmapCreateOptions.None, System.Windows.Media.Imaging.BitmapCacheOption.OnLoad);
                image.Freeze();
                return image;
            }
        }

        // A seamless band: a tiny glint trails the brighter leading edge. Only
        // the brush moves, so the quota endpoint never drifts with the light.
        const double Period = 116;
        readonly TranslateTransform sweep = new TranslateTransform();
        readonly LinearGradientBrush flow = new LinearGradientBrush {
            MappingMode = BrushMappingMode.Absolute, SpreadMethod = GradientSpreadMethod.Repeat,
            StartPoint = new Point(Bar.X, 132), EndPoint = new Point(Bar.X + Period, 132),
            GradientStops = {
                new GradientStop(Art.ColorOf("#F5A920"), 0),
                new GradientStop(Art.ColorOf("#FFCE41"), .22),
                new GradientStop(Art.ColorOf("#FFF5A1"), .26),
                new GradientStop(Art.ColorOf("#FFD349"), .29),
                new GradientStop(Art.ColorOf("#FFE275"), .44),
                new GradientStop(Art.ColorOf("#FFF8BD"), .55),
                new GradientStop(Colors.White, .59),
                new GradientStop(Art.ColorOf("#FFF2A0"), .63),
                new GradientStop(Art.ColorOf("#FFC43A"), .69),
                new GradientStop(Art.ColorOf("#F5A920"), 1)
            }
        };
        const double TravelSeconds = .85;
        readonly RectangleGeometry fill = new RectangleGeometry(Bar, Bar.Height / 2, Bar.Height / 2);
        string rank, label;
        double? used, target, degraded;
        FormattedText rateValue;
        Geometry rateOutline;
        double from, travelStart;

        readonly GoldSparks sparks = new GoldSparks { Visibility = Visibility.Hidden };
        internal TierDisplay()
        {
            flow.Transform = sweep;
            SetTop(sparks, Bar.Y + (Bar.Height - sparks.Height) / 2);
            Children.Add(sparks);
        }
        void PositionFill()
        {
            double width = Bar.Width * used.GetValueOrDefault();
            fill.Rect = new Rect(Bar.X, Bar.Y, width, Bar.Height);
            sparks.Visibility = rank == "S" && width > 0 ? Visibility.Visible : Visibility.Hidden;
            if (sparks.Visibility == Visibility.Visible)
                SetLeft(sparks, Bar.Left + width - sparks.Width / 2);
        }
        internal void Advance(double time)
        {
            double boost = 0;
            if (used != target)
            {
                double p = Art.Limit((time - travelStart) / TravelSeconds);
                used = p >= 1 ? target.Value : from + (target.Value - from) * Art.Smooth(p);
                PositionFill();
                // Even a subpixel increase lights the tip without overstating usage.
                if (target > from) boost = 4 * p * (1 - p);
            }
            if (sparks.Visibility != Visibility.Visible) return;
            sweep.X = (time / 2.1 % 1) * Period;
            sparks.Advance(time, boost);
        }
        internal void Set(QualityTier data, double time)
        {
            string next = data == null ? "" : (data.tier ?? "").Trim().ToUpperInvariant();
            string nextLabel = data == null || string.IsNullOrWhiteSpace(data.label) ? next : data.label.Trim().ToUpperInvariant();
            double? fraction = data != null && data.spent_in_window.HasValue && data.step_usd > 0
                ? Art.Limit(data.spent_in_window.Value / data.step_usd.Value) : (double?)null;
            double? rate = data == null ? null : data.degraded_1h_pct;
            if (rank == next && label == nextLabel && target == fraction && degraded == rate) return;
            if (rateValue == null || rate != degraded)
            {
                degraded = rate;
                string digits = rate.HasValue
                    ? Math.Round(rate.Value, MidpointRounding.AwayFromZero).ToString("00", CultureInfo.InvariantCulture)
                    : "—";
                rateValue = Art.Text(digits, digits.Length > 2 ? 15.5 : 20, RateInk);
                rateValue.SetFontWeight(FontWeights.Bold);
                rateOutline = rateValue.BuildGeometry(new Point(RateBadge.X - rateValue.Width / 2,
                    RateBadge.Y - rateValue.Height / 2));
                rateOutline.Freeze();
            }
            if (target != fraction)
            {
                // Retarget from the current frame, not the previous destination.
                if (used != target) Advance(time);
                if (!used.HasValue || !fraction.HasValue) used = fraction;
                from = used.GetValueOrDefault();
                target = fraction;
                travelStart = time;
            }
            rank = next;
            label = nextLabel;
            PositionFill();
            InvalidateVisual();
        }
        void DrawBadge(DrawingContext dc, Brush color)
        {
            bool dual = label.Length > 1;
            var box = dual ? DualBadge : SingleBadge;
            double radius = box.Height / 2, x = box.X + box.Width / 2, y = box.Y + radius;
            dc.DrawRoundedRectangle(color, Edge, box, radius, radius);
            box.Inflate(-1, -1);
            dc.DrawRoundedRectangle(Gloss, null, box, radius - 1, radius - 1);
            var text = Art.Text(label, dual ? 20 : 24, Ink);
            text.SetFontWeight(FontWeights.Bold);
            double scale = Math.Min(1, (box.Width - 10) / text.Width);
            dc.PushTransform(new ScaleTransform(scale, scale, x, y));
            Art.Center(dc, text, x, y - 1);
            dc.Pop();
        }
        void DrawDegradedRate(DrawingContext dc)
        {
            dc.DrawImage(Brain, BrainBounds);
            dc.DrawGeometry(null, RateArrowEdge, RateArrow);
            dc.DrawGeometry(Art.Gold, null, RateArrow);
            dc.DrawGeometry(null, RateHalo, rateOutline);
            Art.Center(dc, rateValue, RateBadge.X, RateBadge.Y);
        }
        protected override void OnRender(DrawingContext dc)
        {
            Brush color;
            switch (rank)
            {
                case "S": color = Art.Gold; break;
                case "A": color = Purple; break;
                case "B": color = Sky; break;
                case "C": color = Mint; break;
                default: color = Art.Blue; break;
            }
            if (!string.IsNullOrEmpty(label))
            {
                DrawBadge(dc, color);
                DrawDegradedRate(dc);
            }
            if (!used.HasValue) return;
            double radius = Bar.Height / 2;
            dc.DrawRoundedRectangle(Track, null, Bar, radius, radius);
            dc.DrawGeometry(rank == "S" ? flow : color, null, fill);
        }
    }

    // This small surface follows the exact end of the fill. The two staggered
    // sprays use elapsed time, so refreshes don't restart a spark in flight.
    internal sealed class GoldSparks : FrameworkElement
    {
        static readonly Point Origin = new Point(42, 16);
        static readonly Brush Glow = new RadialGradientBrush {
            GradientStops = {
                new GradientStop(Art.ColorOf("#FFFFF7BC"), 0),
                new GradientStop(Art.ColorOf("#C4FFBA14"), .26),
                new GradientStop(Art.ColorOf("#45FF8800"), .57),
                new GradientStop(Art.ColorOf("#00FF8300"), 1)
            }
        };
        static readonly Brush Hot = Art.Solid("#FFFBC3"), Ember = Art.Solid("#FFCA35");
        static readonly Pen Halo = Art.Line(Art.Solid("#62FF9300"), 3.1);
        static readonly Pen Tail = Art.Line(Art.Solid("#FFCB3E"), 1.25);
        static readonly Geometry Flare = Geometry.Parse("M -11,0 L -1.8,-1.4 0,-8 1.8,-1.4 11,0 1.8,1.4 0,8 -1.8,1.4 Z");
        double time, boost;

        internal GoldSparks() { Width = 2 * Origin.X; Height = 2 * Origin.Y; }
        internal void Advance(double t, double growth) { time = t; boost = growth; InvalidateVisual(); }
        static Point Flight(double x, double y, double age)
        {
            return new Point(Origin.X + x * age * (1.6 - .6 * age), Origin.Y + age * (y + 8 * age));
        }
        protected override void OnRender(DrawingContext dc)
        {
            double pulse = .94 + .14 * Math.Sin(time * 23) + .09 * Math.Sin(time * 41);
            dc.DrawEllipse(Glow, null, Origin, 18 * pulse + 10 * boost, 12 * pulse);
            if (boost > 0)
            {
                dc.PushOpacity(boost);
                dc.DrawEllipse(Glow, null, Origin, 20, 10);
                dc.Pop();
            }
            // Keep the outermost sparks inside the rounded cap at full quota.
            double room = Math.Min(1, (TierDisplay.Bar.Right + 14 - Canvas.GetLeft(this) - Origin.X) / 38);
            for (int i = 0; i < 22; ++i)
            {
                double cycle = i < 16 ? time / (.36 + .063 * (i % 5)) + i * .618 : time / .74 + .018 * i;
                double age = cycle - Math.Floor(cycle);
                double seed = i * 7.19 + Math.Floor(cycle) * 2.39;
                double x = 8 + 30 * Math.Abs(Math.Sin(seed * 1.61));
                x *= i % 4 == 0 ? -.58 : room;
                double y = (i % 3 == 1 ? 3 : -16) + 6 * Math.Cos(seed);
                Point head = Flight(x, y, age);
                Point tail = Flight(x, y, Math.Max(0, age - .13 * (1 - age)));
                double r = (i % 3 == 0 ? 1.45 : 1.05) * (1 - .4 * age);
                dc.PushOpacity(1 - Art.Smooth((age - .54) / .46));
                dc.DrawLine(Halo, tail, head);
                dc.DrawLine(Tail, tail, head);
                dc.DrawEllipse(age < .58 ? Hot : Ember, null, head, r, r);
                dc.Pop();
            }
            dc.PushTransform(new TranslateTransform(Origin.X, Origin.Y));
            dc.PushTransform(new ScaleTransform(pulse + .6 * boost, pulse + .24 * boost));
            dc.DrawGeometry(Hot, null, Flare);
            dc.DrawEllipse(Brushes.White, null, new Point(), 2.7, 2.7);
            dc.Pop(); dc.Pop();
        }
    }

    internal sealed class WaterBall
    {
        const double R = 60, GlassScale = .9;
        static readonly Point Center = new Point(R, R);
        static readonly ScaleTransform Inset = new ScaleTransform(GlassScale, GlassScale, R, R);
        static readonly EllipseGeometry Mask = new EllipseGeometry(Center, R - 1, R - 1);
        static readonly Brush Glass = Art.Vertical("#18375B", "#08254D", "#072245");
        static readonly Brush Crest = Art.Vertical("#71F5FF", "#21CAFF", "#3976F2");
        static readonly Brush Water = Art.Vertical("#1BD5F5", "#059BFA", "#0875ED", "#0856D5", "#114CBC");
        static readonly Brush Shade = MakeShade();
        static readonly Brush Glint = Art.Vertical("#80FFFFFF", "#00FFFFFF");
        static readonly Pen Rim = Art.Line(Art.Vertical("#D2C8FFFF", "#604CBFFF", "#995EADFF"), 1.35);
        static readonly Pen Foam = Art.Line(Art.Solid("#93AAFFFF"), 1.0);
        static readonly Brush Bubbles = Art.Solid("#6DE5FFFF");
        static readonly Geometry Reflection = Geometry.Parse("M 21,26 C 27,16 44,6 58,6 C 64,6 62,8 56,9 C 42,12 30,19 21,28 Z");
        static readonly Art.Run Caption = new Art.Run("合格率", 14, Art.Solid("#EEF9FF"), true);
        static readonly Art.Run Percent = new Art.Run("%", 19, Art.White);
        readonly Roller rate = new Roller(32, Art.White, true);
        DrawingGroup settledText;
        double start = -10, oldLevel, level;

        static Brush MakeShade()
        {
            var brush = new RadialGradientBrush { RadiusX = .52, RadiusY = .52 };
            brush.GradientStops.Add(new GradientStop(Art.ColorOf("#35032778"), 0));
            brush.GradientStops.Add(new GradientStop(Art.ColorOf("#08002775"), .66));
            brush.GradientStops.Add(new GradientStop(Art.ColorOf("#28001B69"), .84));
            brush.GradientStops.Add(new GradientStop(Art.ColorOf("#4868EFFF"), .95));
            brush.GradientStops.Add(new GradientStop(Art.ColorOf("#ACBDEFFF"), 1));
            brush.Freeze(); return brush;
        }
        double Level(double t) { return oldLevel + (level - oldLevel) * Art.Smooth((t - start) / .92); }
        internal double Set(double? pct, double t)
        {
            double target = Art.Limit((pct ?? 0) / 100.0);
            if (level != target) { oldLevel = Level(t); level = target; start = t; }
            double next = rate.Set(pct, t);
            if (next != t) settledText = null;
            return next;
        }

        // Two offset traveling waves; both flatten at exactly 0% and 100%.
        readonly Point[] wavePoints = new Point[63];
        void Wave(DrawingContext dc, double y, double amp, double phase, Brush brush, Pen edge)
        {
            var path = new StreamGeometry();
            using (var g = path.Open())
            {
                g.BeginFigure(new Point(-2, 123), true, true);
                for (int i = 0; i < wavePoints.Length; i++)
                {
                    int x = i * 2 - 2;
                    double wave = Math.Sin(x * .057 + phase) + .22 * Math.Sin(x * .101 - phase * .68);
                    wavePoints[i] = new Point(x, y + amp * wave);
                }
                g.PolyLineTo(wavePoints, true, true);
                g.LineTo(new Point(122, 123), false, false);
            }
            path.Freeze();
            dc.DrawGeometry(brush, edge, path);
        }

        internal void Draw(DrawingContext dc, double t)
        {
            double fraction = Level(t), surface = 1 + (1 - fraction) * 118;
            double ripple = (t - start) * 5.0;
            double surge = ripple < 7 ? ripple * Math.Exp(1 - ripple) : 0;
            double motion = Art.Limit(Math.Min(fraction, 1 - fraction) * 14) * (1 + surge * .6);
            dc.PushTransform(Inset);
            dc.DrawEllipse(Glass, null, Center, R, R);
            dc.PushClip(Mask);
            if (fraction > 0)
            {
                Wave(dc, surface - 1.5 * motion, motion * 4.1, t * 1.38, Crest, null);
                Wave(dc, surface + 1.5 * motion, motion * 3.3, -t * 1.86, Water, Foam);
                for (int i = 0; i < 6; ++i)
                {
                    double progress = (t * (.07 + i * .006) + i * .37) % 1;
                    double x = (i % 2 == 0 ? 14 : 106) + Math.Sin(t * .8 + i) * 3 + (i - 2) * 1.8;
                    double y = 114 - progress * 98, r = .7 + .36 * (i % 3);
                    if (y > surface + 9) dc.DrawEllipse(Bubbles, null, new Point(x, y), r, r);
                }
            }
            dc.DrawEllipse(Shade, null, Center, R, R);
            dc.DrawGeometry(Glint, null, Reflection);
            dc.Pop();
            dc.DrawEllipse(null, Rim, Center, R - .75, R - .75);
            dc.Pop();
            if (rate.Moving(t)) DrawText(dc, t);
            else
            {
                if (settledText == null)
                {
                    settledText = new DrawingGroup();
                    using (var text = settledText.Open()) DrawText(text, t);
                    settledText.Freeze();
                }
                dc.DrawDrawing(settledText);
            }
        }
        void DrawText(DrawingContext dc, double t)
        {
            double w = rate.Width(t) + Percent.Width + 1.5;
            double scale = Math.Min(1, 101 * GlassScale / w);
            const double lift = 5;
            dc.PushTransform(new ScaleTransform(scale, scale, R, 54 - lift));
            rate.Draw(dc, R + w / 2 - Percent.Width - 1.5, 52 - lift, t);
            Art.Center(dc, Percent, R + w / 2 - Percent.Width / 2, 57.4 - lift);
            dc.Pop();
            Art.Center(dc, Caption, R, 83 - lift);
        }
    }
}
