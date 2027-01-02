using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Threading;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Shapes;

namespace QualityIsland
{
    // A single panel rather than nested Windows menus. The segmented controls
    // stay open for live preview, and the selected thumb glides between choices.
    public sealed partial class SettingsCard : Border
    {
        readonly StackPanel body = new StackPanel();
        static readonly Brush Muted = Art.Solid("#C0CADA"), Accent = Art.Solid("#A7DBFF");
        static readonly Brush Hover = Art.Solid("#18FFFFFF"), Danger = Art.Solid("#FFA8AC");
        const string Pin = "M5 2 H15 M7 2 V8 L4 11 V12 H16 V11 L13 8 V2 M10 12 V18";
        const string Size = "M2 7 V3 H6 M14 3 H18 V7 M18 13 V17 H14 M6 17 H2 V13 M7 10 H13";
        const string Clock = "M10 2 A8 8 0 1 0 10.01 2 M10 5 V10 L13.6 12";
        const string Collapse = "M3 4 H17 M5 13 L10 8 L15 13 M10 8 V18";
        const string Power = "M10 2 V9 M5.5 4.7 A7.4 7.4 0 1 0 14.5 4.7";
        public Action<bool, int> PreviewSize, ResizeTo;
        public Action<int> RefreshEvery, CollapseAfter;
        public Action TogglePin, Quit;

        static TextBlock Text(string s, double size, Brush color, bool digits = false)
        {
            return new TextBlock { Text = s, FontFamily = new FontFamily(digits ? "Segoe UI Semibold" : "Microsoft YaHei UI"),
                FontSize = size, Foreground = color, VerticalAlignment = VerticalAlignment.Center };
        }
        static Border Row(string icon, string label, UIElement right, bool action, bool quit = false)
        {
            Brush ink = quit ? Danger : Art.White;
            var grid = new Grid { Margin = new Thickness(9, 0, 9, 0) };
            grid.Children.Add(new Path { Width = 20, Height = 20, Data = Geometry.Parse(icon),
                Stroke = quit ? Danger : Accent, StrokeThickness = 1.55, StrokeStartLineCap = PenLineCap.Round,
                StrokeEndLineCap = PenLineCap.Round, StrokeLineJoin = PenLineJoin.Round,
                HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Center });
            var title = Text(label, 14, ink);
            title.Margin = new Thickness(30, 0, 0, 0);
            grid.Children.Add(title);
            if (right != null) grid.Children.Add(right);
            var row = new Border { Background = Brushes.Transparent, Height = action ? 38 : 32, CornerRadius = new CornerRadius(10), Child = grid };
            if (action)
            {
                row.Cursor = Cursors.Hand;
                row.MouseEnter += (s,e) => row.Background = Hover;
                row.MouseLeave += (s,e) => row.Background = Brushes.Transparent;
            }
            return row;
        }
        static UIElement Toggle(bool on)
        {
            return new Border {
                Width = 37, Height = 22, HorizontalAlignment = HorizontalAlignment.Right, CornerRadius = new CornerRadius(11),
                Background = Art.Solid(on ? "#30C786" : "#697283"), Padding = new Thickness(2),
                Child = new Ellipse { Fill = Art.White, Width = 18, Height = 18,
                    HorizontalAlignment = on ? HorizontalAlignment.Right : HorizontalAlignment.Left }
            };
        }
        sealed class Segments : Border
        {
            readonly int[] options;
            readonly Action<int> choose;
            readonly double width;
            readonly TranslateTransform glide = new TranslateTransform();
            readonly Border thumb;
            internal int Current { get; private set; }

            internal Segments(int[] options, int current, Func<int, string> format, Action<int> choose)
            {
                this.options = options; this.choose = choose; Current = current;
                width = 244.0 / options.Length;
                var track = new Grid { Width = 244, Height = 31 };
                thumb = new Border { Background = Art.Vertical("#758196", "#616E83"),
                    Width = width, HorizontalAlignment = HorizontalAlignment.Left, CornerRadius = new CornerRadius(8),
                    BorderThickness = new Thickness(1), BorderBrush = Art.Solid("#30FFFFFF"), RenderTransform = glide };
                track.Children.Add(thumb);
                var buttons = new UniformGrid { Rows = 1 };
                foreach (int value in options)
                {
                    var label = Text(format(value), 13.5, Art.White, value != 0);
                    label.HorizontalAlignment = HorizontalAlignment.Center;
                    var btn = new Border { Background = Brushes.Transparent, CornerRadius = new CornerRadius(8), Child = label, Cursor = Cursors.Hand };
                    btn.MouseEnter += (s,e) => btn.Background = Hover;
                    btn.MouseLeave += (s,e) => btn.Background = Brushes.Transparent;
                    btn.MouseLeftButtonUp += (s,e) => { e.Handled = true; Select(value); };
                    buttons.Children.Add(btn);
                }
                track.Children.Add(buttons);
                CornerRadius = new CornerRadius(11); Padding = new Thickness(3);
                Background = Art.Solid("#39202B3C"); BorderBrush = Art.Solid("#24FFFFFF"); BorderThickness = new Thickness(1);
                Margin = new Thickness(6, 3, 6, 9); Child = track;
                MoveThumb(false);
            }
            void MoveThumb(bool animate)
            {
                int index = Array.IndexOf(options, Current);
                bool visible = thumb.Visibility == Visibility.Visible;
                thumb.Visibility = index < 0 ? Visibility.Hidden : Visibility.Visible;
                if (index < 0) return;
                if (animate && visible)
                    glide.BeginAnimation(TranslateTransform.XProperty, new DoubleAnimation(width * index,
                        TimeSpan.FromSeconds(.25)) { EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut } });
                else
                {
                    glide.BeginAnimation(TranslateTransform.XProperty, null);
                    glide.X = width * index;
                }
            }
            internal void Select(int value)
            {
                if (Current == value) return;
                Current = value;
                MoveThumb(true);
                choose(value);
            }
        }
        // The selection stays in the middle. Move the numbered strip beneath it.
        sealed class SizeReel : FrameworkElement
        {
            const int Step = 5;
            const double Pitch = 244.0 / 5;
            static readonly Brush Track = Art.Solid("#60202B3C"), Edge = Art.Solid("#28FFFFFF");
            static readonly Brush FocusFill = Art.Vertical("#637E99", "#455F7D");
            static readonly Pen Frame = Art.Line(Edge, 1), FocusRing = Art.Line(Art.Solid("#91C9FF"), 1);
            static readonly DependencyProperty OffsetProperty = DependencyProperty.Register("Offset", typeof(double),
                typeof(SizeReel), new FrameworkPropertyMetadata(0.0, FrameworkPropertyMetadataOptions.AffectsRender));
            double Offset { get { return (double)GetValue(OffsetProperty); } set { SetValue(OffsetProperty, value); } }
            readonly Action<int> preview, commit;
            double startX;
            int origin;
            bool down, moved;
            internal int Current { get; private set; }

            internal SizeReel(int value, Action<int> preview, Action<int> commit)
            {
                Current = value; this.preview = preview; this.commit = commit;
                Width = 252; Height = 40; Margin = new Thickness(6, 3, 6, 9);
                Cursor = Cursors.SizeWE;
            }
            static int Limit(int value) { return Math.Max(Island.MinSize, Math.Min(Island.MaxSize, value)); }
            protected override void OnRender(DrawingContext dc)
            {
                double mid = Width / 2, y = Height / 2;
                dc.DrawRoundedRectangle(Track, Frame, new Rect(.5, .5, Width - 1, Height - 1), 11, 11);
                dc.DrawRoundedRectangle(FocusFill, FocusRing, new Rect(mid - Pitch / 2, 4, Pitch, Height - 8), 8, 8);
                dc.PushClip(new RectangleGeometry(new Rect(4, 0, Width - 8, Height)));
                for (int i = -5; i <= 5; i++)
                {
                    double distance = i + Offset;
                    if (Math.Abs(distance) >= 3) continue;
                    int number = Current + i * Step;
                    bool selected = Math.Abs(distance) < .5;
                    string label = number == Limit(number) ? number + "%" : "—";
                    if (Math.Abs(distance) > 1.5) dc.PushOpacity(.7);
                    Art.Center(dc, Art.Text(label, selected ? 15 : 13.5, selected ? Art.White : Muted), mid + distance * Pitch, y);
                    if (Math.Abs(distance) > 1.5) dc.Pop();
                }
                dc.Pop();
            }
            void Settle(double offset)
            {
                Offset = 0;
                BeginAnimation(OffsetProperty, new DoubleAnimation(offset, 0, TimeSpan.FromSeconds(.17)) {
                    EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut }, FillBehavior = FillBehavior.Stop
                });
                InvalidateVisual();
            }
            internal void Nudge(int delta)
            {
                int old = Current;
                Current = Limit(old + delta);
                preview(Current);
                if (old == Current) return;
                Settle(Offset + (Current - old) / (double)Step);
                commit(Current);
            }
            protected override void OnMouseWheel(MouseWheelEventArgs e)
            {
                e.Handled = true;
                if (!down) Nudge(Math.Sign(e.Delta) * Math.Max(1, Math.Abs(e.Delta) / 120));
            }
            protected override void OnMouseLeftButtonDown(MouseButtonEventArgs e)
            {
                e.Handled = true;
                BeginAnimation(OffsetProperty, null);
                startX = e.GetPosition(this).X; origin = Current; moved = false;
                down = CaptureMouse();
                preview(Current);
            }
            protected override void OnMouseMove(MouseEventArgs e)
            {
                if (!down) return;
                e.Handled = true;
                Drag(e.GetPosition(this).X);
            }
            void Drag(double x)
            {
                if (!moved && Math.Abs(x - startX) < 3) return;
                moved = true;
                double cells = (startX - x) / Pitch;
                cells = Math.Max(Math.Floor((Island.MinSize - origin) / (double)Step),
                    Math.Min(Math.Ceiling((Island.MaxSize - origin) / (double)Step), cells));
                int steps = (int)Math.Round(cells, MidpointRounding.AwayFromZero);
                int next = Limit(origin + steps * Step);
                Offset = steps - cells;
                if (Current == next) return;
                Current = next;
                InvalidateVisual();
                preview(Current);
            }
            protected override void OnMouseLeftButtonUp(MouseButtonEventArgs e)
            {
                if (!down) return;
                e.Handled = true;
                double x = e.GetPosition(this).X;
                Drag(x);
                down = false;
                ReleaseMouseCapture();
                if (!moved) Nudge((int)Math.Round((x - Width / 2) / Pitch) * Step);
                else { Settle(Offset); if (origin != Current) commit(Current); }
            }
            protected override void OnLostMouseCapture(MouseEventArgs e)
            {
                base.OnLostMouseCapture(e);
                if (!down) return;
                down = false; Settle(Offset);
                if (origin != Current) commit(Current);
            }
        }
        void SizeControls(bool forPinned, int percent, bool active)
        {
            var hint = Text(active ? "当前  ·  滚轮 ±1%" : "滚轮 ±1%", 12, active ? Accent : Muted);
            hint.HorizontalAlignment = HorizontalAlignment.Right;
            body.Children.Add(Row(Size, forPinned ? "固定大小" : "未固定大小", hint, false));
            body.Children.Add(new SizeReel(percent, value => PreviewSize(forPinned, value), value => ResizeTo(forPinned, value)));
        }
        static Border StepButton(string sign, Action step)
        {
            var label = Text(sign, 17, Accent, true);
            label.HorizontalAlignment = HorizontalAlignment.Center;
            var normal = Art.Solid("#39202B3C");
            var button = new Border { CornerRadius = new CornerRadius(8), Width = 28, Height = 26,
                Background = normal, Child = label, Cursor = Cursors.Hand };
            button.MouseEnter += (s,e) => button.Background = Hover;
            button.MouseLeave += (s,e) => button.Background = normal;
            button.MouseLeftButtonUp += (s,e) => { e.Handled = true; step(); };
            return button;
        }
        void DelayControls(int ms)
        {
            Func<int, string> duration = value => value == 0 ? "立即" : (value / 1000.0).ToString("0.#") + "s";
            var valueLabel = Text(duration(ms), 13, Art.White);
            valueLabel.MinWidth = 52; valueLabel.TextAlignment = TextAlignment.Center;
            var delays = new Segments(new int[] { 0, 500, 1000, 2000, 3000, 5000 }, ms, duration, value => {
                valueLabel.Text = duration(value);
                CollapseAfter(value);
            });
            var stepper = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right };
            stepper.Children.Add(StepButton("−", () => delays.Select(Math.Max(0, delays.Current - 500))));
            stepper.Children.Add(valueLabel);
            stepper.Children.Add(StepButton("+", () => delays.Select(delays.Current + 500)));
            body.Children.Add(Row(Collapse, "移出后收起", stepper, false));
            body.Children.Add(delays);
        }
        void Divider()
        {
            body.Children.Add(new Border { Background = Art.Solid("#27FFFFFF"), Height = 1, Margin = new Thickness(9, 5, 9, 5) });
        }
        public SettingsCard(int unpinnedPercent, int pinnedPercent, int seconds, bool pinned, string stamp, bool online,
            int collapseMs = 2000, Color? tint = null, int transparency = 28, bool hasBusyFeed = false)
        {
            Padding = new Thickness(11, 10, 11, 9);
            Background = Art.Vertical("#454D5B", "#393F4C", "#323744");
            BorderBrush = Art.Vertical("#778191", "#596071", "#4E5665");
            BorderThickness = new Thickness(1); CornerRadius = new CornerRadius(21);
            Effect = new DropShadowEffect { Color = Colors.Black, ShadowDepth = 5, Direction = 270, Opacity = .35, BlurRadius = 17 };
            TextOptions.SetTextRenderingMode(this, TextRenderingMode.Grayscale);
            var heading = new Grid { Height = 33, Margin = new Thickness(10, 0, 10, 0) };
            var status = new Ellipse { Width = 8, Height = 8, Fill = online ? Art.Green : Muted, HorizontalAlignment = HorizontalAlignment.Left };
            heading.Children.Add(status);
            var title = Text("质量统计", 15, Art.White);
            title.FontWeight = FontWeights.SemiBold; title.Margin = new Thickness(17, 0, 0, 0);
            heading.Children.Add(title);
            var time = Text(stamp == null ? "等待同步" : stamp + "  更新", 12, Muted);
            time.HorizontalAlignment = HorizontalAlignment.Right; heading.Children.Add(time); body.Children.Add(heading);
            Divider();
            var pin = Row(Pin, "固定展开", Toggle(pinned), true);
            var pinHint = Text("按住 Alt 操作", 12, Muted);
            pinHint.HorizontalAlignment = HorizontalAlignment.Right;
            pinHint.Margin = new Thickness(0, 0, 48, 0);
            ((Grid)pin.Child).Children.Add(pinHint);
            pin.MouseLeftButtonUp += (s,e) => { e.Handled = true; TogglePin(); };
            body.Children.Add(pin);
            SizeControls(false, unpinnedPercent, !pinned);
            SizeControls(true, pinnedPercent, pinned);
            DelayControls(collapseMs);
            var hint = Text(hasBusyFeed ? "并发 1s · 收起暂停" : "收起暂停", 12, Muted);
            hint.HorizontalAlignment = HorizontalAlignment.Right;
            body.Children.Add(Row(Clock, "质量刷新", hint, false));
            body.Children.Add(new Segments(new int[] {5, 15, 30, 60}, seconds, value => value + "s", value => RefreshEvery(value)));
            GlassControls(tint ?? Art.ColorOf("#435167"), transparency);
            Divider();
            var quit = Row(Power, "退出灵动岛", null, true, true);
            quit.MouseLeftButtonUp += (s,e) => { e.Handled = true; Quit(); };
            body.Children.Add(quit);
            Child = body;
        }
        // The island is non-activating, so a popup cannot rely on receiving KeyDown.
        [DllImport("user32.dll")]
        static extern short GetAsyncKeyState(int key);

        internal void Show(UIElement target, Action close)
        {
            var root = new Border { Padding = new Thickness(19, 13, 19, 22), Child = this };
            root.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
            double fit = SystemParameters.WorkArea.Height / root.DesiredSize.Height;
            if (fit < 1) root.LayoutTransform = new ScaleTransform(fit, fit);
            // Anchor to the window, not the scaled island: the controls must stay put while dragging.
            var host = Window.GetWindow(target);
            var popup = new Popup { PlacementTarget = host, Placement = PlacementMode.Relative,
                AllowsTransparency = true, StaysOpen = false, Child = root,
                HorizontalOffset = Mouse.GetPosition(host).X - root.DesiredSize.Width * Math.Min(1, fit) / 2,
                VerticalOffset = Math.Max(0, Math.Min(host.ActualHeight - root.Padding.Bottom,
                    SystemParameters.WorkArea.Bottom - host.Top - root.DesiredSize.Height)) };
            root.PreviewMouseDown += (s, e) => {
                if (e.ChangedButton == MouseButton.Right || !new Rect(RenderSize).Contains(e.GetPosition(this)))
                {
                    e.Handled = true;
                    popup.IsOpen = false;
                }
            };
            var away = new Stopwatch();
            bool entered = false;
            var watch = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(32) };
            watch.Tick += (s, e) => {
                var bounds = new Rect(RenderSize);
                bounds.Inflate(4, 4);
                bool inside = bounds.Contains(Mouse.GetPosition(this));
                entered |= inside;
                bool atSource = !entered && target.InputHitTest(Mouse.GetPosition(target)) != null;
                if (IsMouseCaptureWithin || inside || atSource) away.Reset();
                else if (!away.IsRunning) away.Start();
                if (GetAsyncKeyState(0x1B) < 0 || away.ElapsedMilliseconds >= 450) popup.IsOpen = false;
            };
            popup.Opened += (s, e) => watch.Start();
            popup.Closed += (s, e) => { watch.Stop(); close(); };
            var pin = TogglePin; var quit = Quit;
            TogglePin = () => { popup.IsOpen = false; pin(); };
            Quit = () => { popup.IsOpen = false; quit(); };
            var translate = new TranslateTransform();
            RenderTransform = translate;
            popup.IsOpen = true;
            translate.BeginAnimation(TranslateTransform.YProperty, new DoubleAnimation(-6, 0,
                TimeSpan.FromSeconds(.21)) { EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut } });
            BeginAnimation(OpacityProperty, new DoubleAnimation(0, 1, TimeSpan.FromSeconds(.15)));
        }
    }
}
