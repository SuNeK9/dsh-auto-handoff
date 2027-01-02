using System;
using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Effects;
using System.Windows.Threading;

namespace QualityIsland
{
    // Split off the water so the steady-state animation redraws only a 120px square.
    internal sealed class Layer : FrameworkElement
    {
        readonly Action<DrawingContext> paint;
        internal Layer(double w, double h, Action<DrawingContext> paint)
        {
            Width = w; Height = h; this.paint = paint;
        }
        protected override void OnRender(DrawingContext dc) { paint(dc); }
    }

    public sealed class Island : Canvas
    {
        const double W = Art.FaceWidth, H = 148, Pad = 20, TopGap = 12;
        internal const double FoldWidth = 220, FoldHeight = 22.5, FoldTop = 6;
        readonly GlassPane shell = new GlassPane {
            Effect = new DropShadowEffect { Color = Colors.Black, BlurRadius = 18, Direction = 270, ShadowDepth = 5, Opacity = .32 }
        };
        readonly Spectrum spectrum = new Spectrum();
        readonly Border ribbon = new Border {
            BorderThickness = new Thickness(.7), BorderBrush = Art.Vertical("#BFFFFFFF", "#2CFFFFFF")
        };
        readonly Canvas face = new Canvas { Width = W, Height = H, RenderTransformOrigin = new Point(.5, 0) };
        readonly ScaleTransform zoom = new ScaleTransform();
        readonly Border handleHit = new Border { Width = FoldWidth + 16, Height = FoldTop + FoldHeight, Background = Art.Solid("#01000000") };
        readonly WaterBall ball = new WaterBall();
        readonly PassForecast forecast = new PassForecast();
        readonly Roller[] numbers = {
            new Roller(36, Art.White), new Roller(25, Art.Secondary), new Roller(36, Art.White),
            new Roller(36, Art.White), new Roller(36, Art.White), new Roller(25, Art.Secondary),
            new Roller(36, Art.White, currency: true), new Roller(30, Art.White)
        };
        static readonly Art.Run Slash = new Art.Run("/", 23, Art.Solid("#707179"));
        static readonly Brush FooterInk = Art.Solid("#D4DBE6");
        Art.Run stampText, previousStamp, hintText;
        string hintAction;
        int hintSeconds;
        readonly Layer water, values, footer;
        readonly TierDisplay tier = new TierDisplay { Width = W, Height = H };
        readonly Stopwatch clock = Stopwatch.StartNew();
        readonly DispatcherTimer frames = new DispatcherTimer(DispatcherPriority.Render);
        readonly DispatcherTimer hoverDelay = new DispatcherTimer();
        double Now { get { return clock.Elapsed.TotalSeconds; } }
        double openness, from, motionStart = -5, lastTick;
        bool expanded, pinned, over, skipHover, menuOpen, rolling, changingTime;
        string synced;
        double lastGood = -1, statusStart = -5;
        bool failed;

        public Island()
        {
            Width = W + Pad * 2; Height = H + TopGap + 25;
            Cursor = Cursors.Hand;
            TextOptions.SetTextRenderingMode(this, TextRenderingMode.Grayscale);
            TextOptions.SetTextFormattingMode(this, TextFormattingMode.Ideal);
            water = new Layer(120, 120, dc => ball.Draw(dc, Now));
            values = new Layer(W, H, DrawValues);
            footer = new Layer(Art.FooterWidth, 28, DrawFooter);
            face.RenderTransform = zoom;
            Add(this, shell, 0, 0);
            ribbon.Background = spectrum.Brush;
            Add(this, ribbon, 0, 0);
            Add(this, face, Pad, TopGap);
            const double textLift = 20;
            Add(face, water, 14, 14);
            Add(face, new Layer(W, H, Art.Labels), 0, -textLift);
            Add(face, values, 0, -textLift);
            Add(face, footer, Art.FooterLeft, 113 - textLift);
            Add(face, tier, 0, 0);
            Add(this, handleHit, (Width - handleHit.Width) / 2, 0);
            LayoutShell();
            frames.Tick += Tick;
            hoverDelay.Tick += (sender, e) => {
                hoverDelay.Stop();
                if (!pinned && !menuOpen) Animate(over);
            };
            MouseEnter += (s, e) => Hover(true);
            MouseLeave += (s, e) => { skipHover = false; Hover(false); };
            MouseLeftButtonDown += (s, e) => { Toggle(); e.Handled = true; };
            // The popup sits below the island. Opening on press would dismiss it
            // on the matching release, which is outside the popup's bounds.
            bool menuRequested = false;
            MouseRightButtonDown += (s, e) => { menuRequested = !menuOpen; e.Handled = true; };
            MouseRightButtonUp += (s, e) => {
                if (menuRequested && !menuOpen) ShowMenu();
                menuRequested = false;
                e.Handled = true;
            };
            Unloaded += (s, e) => { frames.Stop(); hoverDelay.Stop(); };
        }

        static void Add(Canvas parent, UIElement element, double x, double y)
        {
            SetLeft(element, x); SetTop(element, y); parent.Children.Add(element);
        }
        void CenterRatio(DrawingContext dc, int i, double x, double time, Roller middle = null)
        {
            var a = numbers[i]; var b = numbers[i + 1];
            double left = middle == null ? a.Width(time) : a.OccupiedWidth(time);
            double right = middle == null ? b.Width(time) : b.OccupiedWidth(time);
            double gap = middle == null ? 26 : 23;
            double total = left + gap + right + (middle == null ? 0 : middle.OccupiedWidth(time) + gap);
            double scale = Math.Min(1, (middle == null ? 146 : 148) / total);
            dc.PushTransform(new ScaleTransform(scale, scale, x, 89));
            double cut = x - total / 2 + left;
            a.Draw(dc, cut, 88, time);
            Art.Center(dc, Slash, cut + gap / 2, 92);
            if (middle != null)
            {
                double end = x + total / 2 - right;
                middle.Draw(dc, end - gap, 90, time);
                Art.Center(dc, Slash, end - gap / 2, 92);
            }
            b.Draw(dc, x + total / 2, 92, time);
            dc.Pop();
        }
        static void CenterNumber(DrawingContext dc, Roller number, double x, double maxWidth, double time)
        {
            double w = number.Width(time), scale = Math.Min(1, maxWidth / w);
            // During a carry the incoming digits can be wider than the interpolated text.
            bool moving = number.Moving(time);
            if (moving) dc.PushClip(new RectangleGeometry(new Rect(x - maxWidth / 2, 62, maxWidth, 52)));
            dc.PushTransform(new ScaleTransform(scale, scale, x, 88));
            number.Draw(dc, x + w / 2, 88, time);
            dc.Pop();
            if (moving) dc.Pop();
        }
        void DrawValues(DrawingContext dc)
        {
            double t = Now;
            CenterRatio(dc, 0, Art.Columns[0], t);
            CenterNumber(dc, numbers[2], Art.Columns[1], 106, t);
            CenterNumber(dc, numbers[3], Art.Columns[2], 106, t);
            CenterRatio(dc, 4, Art.Columns[3], t, numbers[7]);
            CenterNumber(dc, numbers[6], Art.Columns[4], 130, t);
        }

        void DrawFooter(DrawingContext dc)
        {
            double center = footer.Width / 2;
            string action = previewPinned.HasValue ? (previewPinned.Value ? "固定预览" : "未固定预览")
                : pinned ? "Alt+单击收起" : "单击固定";
            if (failed || synced == null)
            {
                string info = failed ? (synced == null ? "暂未连接" : "上次同步 " + synced) + "   ·   正在重试" : "正在同步…";
                var status = Art.Text(info, 16, failed ? Art.Amber : FooterInk, true);
                Art.Center(dc, status, center, 14);
            }
            else
            {
                var stamp = stampText;
                if (hintAction != action || hintSeconds != Seconds)
                {
                    hintAction = action; hintSeconds = Seconds;
                    hintText = new Art.Run("· 质量 " + Seconds + (Dual ? "s/号 · " : "s · ") + (HasBusyFeed ? "并发 1s · " : "") + action, 16, FooterInk, true);
                }
                var hint = hintText;
                // Reserve the forecast slot so the clock stays still as the digits roll.
                double slot = forecast.Available ? PassForecast.Width + 12 : 0;
                const double dot = 8, gap = 9;
                double row = slot + dot + gap + stamp.Width + gap + hint.Width;
                dc.PushTransform(new ScaleTransform(Math.Min(1, footer.Width / row), 1, center, 14));
                double left = center - row / 2;
                if (forecast.Available) forecast.Draw(dc, left + PassForecast.Width / 2, 14, Now);
                left += slot;
                dc.DrawEllipse(Art.Green, null, new Point(left + dot / 2, 14.5), dot / 2, dot / 2);
                double x = left + dot + gap + stamp.Width / 2;
                double p = Art.Smooth((Now - statusStart) / .32);
                if (p < 1 && previousStamp != null)
                {
                    dc.PushOpacity(1 - p);
                    Art.Center(dc, previousStamp, x, 14 - 5 * p);
                    dc.Pop();
                }
                dc.PushOpacity(p);
                Art.Center(dc, stamp, x, 14 + 5 * (1-p));
                dc.Pop();
                Art.Center(dc, hint, x + stamp.Width / 2 + gap + hint.Width / 2, 14);
                dc.Pop();
            }
        }

        public void Update(Sample sample)
        {
            failed = sample == null;
            if (failed) { footer.InvalidateVisual(); return; }
            double t = Now;
            lastGood = statusStart = t;
            changingTime = true;
            DateTimeOffset stamp;
            if (!DateTimeOffset.TryParse(sample.synced_at, out stamp)) stamp = DateTimeOffset.Now;
            previousStamp = stampText;
            string time = stamp.ToLocalTime().ToString("HH:mm:ss");
            if (time != synced) stampText = new Art.Run(time, 22, Art.White);
            synced = time;
            tier.Set(sample.quality_tier, t);
            double next = ball.Set(sample.pass_rate_pct, t);
            // Offset the forecast row slightly without delaying the main counters.
            forecast.Set(sample, next + .03);
            next = numbers[0].Set(sample.passed, next);
            next = numbers[1].Set(sample.judged, next);
            next = numbers[2].Set(sample.failed, next);
            next = numbers[3].Set(sample.in_progress, next);
            numbers[5].Set(sample.concurrency_max, next);
            rolling = NumbersMoving(t);
            if (expanded) Wake();
        }

        public void UpdateBusy(int? count) { UpdateCounter(numbers[4], count); }
        public void UpdateSessions(int? count) { UpdateCounter(numbers[7], count); }
        public void UpdateUsage(long? totalUsd) { UpdateCounter(numbers[6], totalUsd > 0 ? totalUsd : null); }

        bool NumbersMoving(double t)
        {
            foreach (var number in numbers) if (number.Moving(t)) return true;
            return false;
        }
        void UpdateCounter(Roller counter, long? value)
        {
            double t = Now;
            counter.SetCounter(value, t);
            if (!counter.Moving(t)) return;
            rolling = true;
            if (expanded) Wake();
        }

        void LayoutShell()
        {
            double w = FoldWidth + (W - FoldWidth) * openness, h = FoldHeight + (H - FoldHeight) * openness;
            shell.Width = w; shell.Height = h;
            shell.CornerRadius = new CornerRadius(h / 2);
            SetLeft(shell, (Width - w) / 2);
            SetTop(shell, FoldTop + (TopGap - FoldTop) * openness);
            ribbon.Width = w; ribbon.Height = h; ribbon.CornerRadius = shell.CornerRadius;
            SetLeft(ribbon, GetLeft(shell)); SetTop(ribbon, GetTop(shell));
            // A non-zero shadow on a layered window also intercepts clicks below the strip.
            shell.Opacity = shell.Alpha * Art.Smooth(openness / .12);
            ribbon.Opacity = 1 - Art.Smooth(openness / .36);
            zoom.ScaleX = zoom.ScaleY = .75 + .25 * openness;
            face.Opacity = Art.Smooth((openness - .64) / .36);
            face.Visibility = openness > .64 ? Visibility.Visible : Visibility.Hidden;
        }
        void Wake()
        {
            lastTick = Now;
            frames.Interval = TimeSpan.FromMilliseconds(15);
            frames.Start();
        }
        void Tick(object sender, EventArgs e)
        {
            double t = Now, dt = t - lastTick;
            lastTick = t;
            double target = expanded ? 1 : 0;
            if (openness != target)
            {
                double phase = Art.Limit((t - motionStart) / (expanded ? .49 : .34));
                double eased = expanded ? 1 - Math.Pow(1-phase, 3) * Math.Cos(phase * 3.3) : Art.Smooth(phase);
                openness = phase >= 1 ? target : from + (target - from) * eased;
                LayoutShell();
            }
            if (openness < .36) spectrum.Advance(dt);
            if (openness == 0 && !expanded)
            {
                if (frames.Interval.TotalMilliseconds != 33) frames.Interval = TimeSpan.FromMilliseconds(33);
                return;
            }
            if (openness > .64)
            {
                water.InvalidateVisual();
                tier.Advance(t);
            }
            if (rolling)
            {
                values.InvalidateVisual();
                rolling = NumbersMoving(t);
            }
            if (t - lastGood > Seconds + 9 && !failed) { failed = true; footer.InvalidateVisual(); }
            if (changingTime)
            {
                footer.InvalidateVisual();
                changingTime = t - statusStart < .32 || forecast.Moving(t);
            }
            bool animating = openness != target || rolling || t - statusStart < .94;
            frames.Interval = TimeSpan.FromMilliseconds(animating ? 15 : 32);
        }
        void Animate(bool show)
        {
            hoverDelay.Stop();
            if (expanded == show) return;
            expanded = show; from = openness; motionStart = Now;
            if (show) { lastGood = Now; values.InvalidateVisual(); footer.InvalidateVisual(); }
            RefreshChanged(show ? Seconds : 0);
            Wake();
        }
        internal const int MinSize = 50, MaxSize = 150;
        internal bool HasBusyFeed, Dual;
        internal int UnpinnedPercent = 80, PinnedPercent = 80, Seconds = 5, CollapseMs = 2000;
        internal event Action SizeSelected = delegate {};
        internal event Action<int, bool> ScaleChanged = delegate {};
        bool? previewPinned;
        internal void PreviewSize(bool forPinned, int percent)
        {
            previewPinned = forPinned;
            if (!expanded) Animate(true);
            ScaleChanged(percent, false);
            footer.InvalidateVisual();
        }
        internal void EndSizePreview()
        {
            if (!previewPinned.HasValue) return;
            previewPinned = null;
            ScaleChanged(pinned ? PinnedPercent : UnpinnedPercent, true);
            footer.InvalidateVisual();
        }
        internal void SelectSize(bool forPinned, int percent)
        {
            if (forPinned) PinnedPercent = percent;
            else UnpinnedPercent = percent;
            if (pinned == forPinned) ScaleChanged(percent, false);
            SizeSelected();
        }
        internal event Action<bool> PinChanged = delegate {};
        void SetPinned(bool value)
        {
            if (pinned == value) return;
            pinned = value;
            PinChanged(pinned);
            if (PinnedPercent != UnpinnedPercent) ScaleChanged(pinned ? PinnedPercent : UnpinnedPercent, true);
        }
        internal event Action<int> CollapseSelected = delegate {};
        internal event Action<int> IntervalSelected = delegate {};
        internal event Action<int> RefreshChanged = delegate {};
        internal void Reveal()
        {
            Animate(true); footer.InvalidateVisual();
            if (!over && !pinned)
            {
                hoverDelay.Interval = TimeSpan.FromSeconds(4.5);
                hoverDelay.Start();
            }
        }
        public void Open() { SetPinned(true); Reveal(); }
        void Toggle()
        {
            if (!pinned) { Open(); return; }
            SetPinned(false); skipHover = over; Animate(false);
        }
        void Hover(bool inside)
        {
            over = inside;
            hoverDelay.Stop();
            if (pinned || menuOpen || skipHover || inside == expanded) return;
            hoverDelay.Interval = TimeSpan.FromMilliseconds(inside ? 150 : CollapseMs);
            hoverDelay.Start();
        }
        void TogglePinFromMenu()
        {
            if (!pinned) { Open(); return; }
            SetPinned(false);
            skipHover = false;
            Animate(true);
            footer.InvalidateVisual();
            Hover(IsMouseOver);
        }
        internal event Action<Color, int> GlassSelected = delegate {};
        internal void SetGlass(Color tint, int transparency)
        {
            shell.Set(tint, transparency);
            shell.Opacity = shell.Alpha * Art.Smooth(openness / .12);
        }
        void ShowMenu()
        {
            hoverDelay.Stop(); menuOpen = true;
            var menu = new SettingsCard(UnpinnedPercent, PinnedPercent, Seconds, pinned, synced,
                expanded && !failed && synced != null, CollapseMs, shell.Tint, shell.Transparency, HasBusyFeed, Dual);
            menu.PreviewGlass = (tint, transparency) => {
                if (!expanded) Animate(true);
                SetGlass(tint, transparency);
            };
            menu.SaveGlass = (tint, transparency) => GlassSelected(tint, transparency);
            menu.CollapseAfter = value => { CollapseMs = value; CollapseSelected(value); };
            menu.PreviewSize = PreviewSize;
            menu.ResizeTo = SelectSize;
            menu.RefreshEvery = value => {
                Seconds = value; IntervalSelected(value);
                RefreshChanged(expanded ? Seconds : 0);
                footer.InvalidateVisual();
            };
            menu.TogglePin = TogglePinFromMenu;
            menu.Quit = () => Window.GetWindow(this).Close();
            menu.Show(this, () => { menuOpen = false; EndSizePreview(); Hover(IsMouseOver); });
        }
    }
}
