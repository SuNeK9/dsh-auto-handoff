using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace QualityIsland
{
    public sealed partial class SettingsCard
    {
        public Action<Color, int> PreviewGlass, SaveGlass;

        void GlassControls(Color tint, int transparency)
        {
            new GlassEditor(this, tint, transparency).AddRows(body);
        }

        // Each drag has one owner and exactly one commit, including capture transfer.
        sealed class GlassPad : Border
        {
            readonly Action<DrawingContext> paint;
            readonly Action<Point> adjust;
            readonly Action save;
            Point last;
            bool dragging;

            internal GlassPad(double width, double height, Cursor cursor, Action<DrawingContext> paint,
                Action<Point> adjust, Action save)
            {
                Width = width; Height = height; Cursor = cursor; Background = Brushes.Transparent;
                this.paint = paint; this.adjust = adjust; this.save = save;
            }
            protected override void OnRender(DrawingContext dc)
            {
                base.OnRender(dc);
                if (paint != null) paint(dc);
            }
            void Begin(Point p)
            {
                dragging = true; last = p; adjust(p);
            }
            void Move(Point p)
            {
                if (!dragging || p == last) return;
                last = p; adjust(p);
            }
            void Finish()
            {
                if (!dragging) return;
                dragging = false;
                if (IsMouseCaptured) ReleaseMouseCapture();
                save();
            }
            protected override void OnMouseLeftButtonDown(MouseButtonEventArgs e)
            {
                e.Handled = true;
                CaptureMouse();
                Begin(e.GetPosition(this));
                if (!IsMouseCaptured) Finish();
            }
            protected override void OnMouseMove(MouseEventArgs e)
            {
                if (!dragging) return;
                e.Handled = true; Move(e.GetPosition(this));
            }
            protected override void OnMouseLeftButtonUp(MouseButtonEventArgs e)
            {
                if (!dragging) return;
                e.Handled = true; Move(e.GetPosition(this)); Finish();
            }
            protected override void OnLostMouseCapture(MouseEventArgs e)
            {
                base.OnLostMouseCapture(e); Finish();
            }
        }

        sealed class GlassEditor
        {
            const string Palette = "M10 2 A8 8 0 1 0 10 18 C13 18 12 15 11.5 14 C10.5 11 18 14 18 9 A8 7 0 0 0 10 2 Z M6 9 h.7 M9 6 h.7 M13.5 7 h.7 M6.8 13 h.7";
            const string Drop = "M10 1.8 C8 5 3.8 9 3.8 12 A6.2 6.2 0 1 0 16.2 12 C16.2 9 12 5 10 1.8 Z M7 12 Q7 15 10 15";
            static readonly Color DefaultTint = Art.ColorOf("#435167");
            static readonly Color[] Presets = { DefaultTint, Art.ColorOf("#7894BA"), Art.ColorOf("#4D91E9"),
                Art.ColorOf("#9071D4"), Art.ColorOf("#CE7EAB"), Art.ColorOf("#E59D6B"),
                Art.ColorOf("#56B6A6"), Art.ColorOf("#9CA5B4") };
            static readonly Pen Edge = Art.Line(Art.Solid("#56FFFFFF"), 1);
            static readonly Pen Shadow = Art.Line(Art.Solid("#AA132035"), 3.5);
            static readonly Pen Ring = Art.Line(Art.White, 1.8);
            static readonly Brush SpectrumBrush = SpectrumFill();
            static readonly Brush Wash = new LinearGradientBrush(Color.FromArgb(0, 255, 255, 255), Colors.White, 90);
            static readonly Brush Checks = CheckerFill();
            readonly SettingsCard card;
            readonly TextBlock hex = Text("", 12, Muted, true), percentage = Text("", 14, Accent, true);
            readonly Border sample = new Border { Width = 23, Height = 16, CornerRadius = new CornerRadius(5),
                BorderThickness = new Thickness(1), BorderBrush = Edge.Brush, Margin = new Thickness(0, 0, 6, 0) };
            readonly GlassPad plane, brightness, swatches, slider;
            double h, s, v;
            int transparency;
            Color tint;

            internal GlassEditor(SettingsCard card, Color color, int percent)
            {
                this.card = card;
                transparency = Math.Max(0, Math.Min(100, percent));
                SetColor(color);
                plane = new GlassPad(224, 64, Cursors.Cross, PaintPlane, p => {
                    h = Art.Limit((p.X - 4) / 216); s = 1 - Art.Limit((p.Y - 4) / 56);
                    tint = Hsv(h, s, v); Update(true);
                }, Save);
                brightness = new GlassPad(24, 64, Cursors.SizeNS, PaintBrightness, p => {
                    v = 1 - Art.Limit((p.Y - 4) / 56); tint = Hsv(h, s, v); Update(true);
                }, Save);
                swatches = new GlassPad(252, 28, Cursors.Hand, PaintSwatches, p => {
                    int i = Math.Min(Presets.Length - 1, (int)(Art.Limit(p.X / 252) * Presets.Length));
                    SetColor(Presets[i]); Update(true);
                }, Save);
                slider = new GlassPad(252, 24, Cursors.SizeWE, PaintSlider, p => {
                    transparency = (int)Math.Round(100 * Art.Limit((p.X - 8) / 236), MidpointRounding.AwayFromZero);
                    Update(true);
                }, Save);
            }
            internal void AddRows(StackPanel panel)
            {
                var right = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Right };
                hex.Width = 67;
                var reset = new GlassPad(44, 24, Cursors.Hand, null, p => {
                    SetColor(DefaultTint); transparency = 28; Update(true);
                }, Save);
                reset.Background = Art.Solid("#2460AEF2"); reset.CornerRadius = new CornerRadius(7);
                var label = Text("默认", 12, Accent); label.HorizontalAlignment = HorizontalAlignment.Center;
                reset.Child = label;
                right.Children.Add(sample); right.Children.Add(hex); right.Children.Add(reset);
                panel.Children.Add(Row(Palette, "玻璃色调", right, false));
                var picker = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(6, 1, 6, 0) };
                brightness.Margin = new Thickness(4, 0, 0, 0);
                picker.Children.Add(plane); picker.Children.Add(brightness); panel.Children.Add(picker);
                panel.Children.Add(swatches);
                percentage.HorizontalAlignment = HorizontalAlignment.Right;
                var opacity = Row(Drop, "透明度", percentage, false); opacity.Height = 28;
                panel.Children.Add(opacity); panel.Children.Add(slider);
                Update(false);
            }
            void Update(bool preview)
            {
                hex.Text = string.Format("#{0:X2}{1:X2}{2:X2}", tint.R, tint.G, tint.B);
                percentage.Text = transparency + "%";
                sample.Background = new SolidColorBrush(tint);
                plane.InvalidateVisual(); brightness.InvalidateVisual(); swatches.InvalidateVisual(); slider.InvalidateVisual();
                if (preview && card.PreviewGlass != null) card.PreviewGlass(tint, transparency);
            }
            void Save()
            {
                if (card.SaveGlass != null) card.SaveGlass(tint, transparency);
            }

            // HSV is retained across drags so moving through black or grey never loses the chosen hue.
            void SetColor(Color color)
            {
                tint = Color.FromRgb(color.R, color.G, color.B);
                double r = color.R, g = color.G, b = color.B;
                double max = Math.Max(r, Math.Max(g, b)), delta = max - Math.Min(r, Math.Min(g, b));
                v = max / 255; s = max == 0 ? 0 : delta / max;
                if (delta == 0) return;
                h = (max == r ? (g - b) / delta : max == g ? 2 + (b - r) / delta : 4 + (r - g) / delta) / 6;
                if (h < 0) h += 1;
            }
            static Color Hsv(double hue, double saturation, double value)
            {
                double n = 6 * hue, f = n - Math.Floor(n), max = value * 255;
                byte a = (byte)Math.Round(max), b = (byte)Math.Round(max * (1 - saturation));
                byte c = (byte)Math.Round(max * (1 - f * saturation)), d = (byte)Math.Round(max * (1 - (1 - f) * saturation));
                switch ((int)n % 6)
                {
                    case 0: return Color.FromRgb(a, d, b);
                    case 1: return Color.FromRgb(c, a, b);
                    case 2: return Color.FromRgb(b, a, d);
                    case 3: return Color.FromRgb(b, c, a);
                    case 4: return Color.FromRgb(d, b, a);
                    default: return Color.FromRgb(a, b, c);
                }
            }
            static Brush SpectrumFill()
            {
                var brush = new LinearGradientBrush { StartPoint = new Point(0, 0), EndPoint = new Point(1, 0) };
                for (int i = 0; i <= 6; i++) brush.GradientStops.Add(new GradientStop(Hsv(i / 6.0, 1, 1), i / 6.0));
                brush.Freeze(); return brush;
            }
            static Brush CheckerFill()
            {
                var tile = new DrawingGroup();
                using (var dc = tile.Open())
                {
                    dc.DrawRectangle(Art.Solid("#526078"), null, new Rect(0, 0, 10, 10));
                    var light = Art.Solid("#8997AC");
                    dc.DrawRectangle(light, null, new Rect(0, 0, 5, 5));
                    dc.DrawRectangle(light, null, new Rect(5, 5, 5, 5));
                }
                var brush = new DrawingBrush(tile) { TileMode = TileMode.Tile, ViewportUnits = BrushMappingMode.Absolute,
                    Viewport = new Rect(0, 0, 10, 10) };
                brush.Freeze(); return brush;
            }
            void PaintPlane(DrawingContext dc)
            {
                var r = new Rect(2, 2, 220, 60);
                dc.DrawRoundedRectangle(SpectrumBrush, null, r, 9, 9);
                dc.DrawRoundedRectangle(Wash, Edge, r, 9, 9);
                var p = new Point(4 + 216 * h, 4 + 56 * (1 - s));
                dc.DrawEllipse(new SolidColorBrush(tint), Shadow, p, 5, 5);
                dc.DrawEllipse(null, Ring, p, 5, 5);
            }
            void PaintBrightness(DrawingContext dc)
            {
                var fill = new LinearGradientBrush(Hsv(h, s, 1), Colors.Black, 90);
                dc.DrawRoundedRectangle(fill, Edge, new Rect(3, 2, 18, 60), 7, 7);
                var mark = new Rect(1.5, 1.5 + 56 * (1 - v), 21, 5);
                dc.DrawRoundedRectangle(null, Shadow, mark, 2, 2);
                dc.DrawRoundedRectangle(null, Ring, mark, 2, 2);
            }
            void PaintSwatches(DrawingContext dc)
            {
                for (int i = 0; i < Presets.Length; ++i)
                {
                    var p = new Point((i + .5) * 252 / Presets.Length, 14);
                    dc.DrawEllipse(new SolidColorBrush(Presets[i]), Edge, p, 8.5, 8.5);
                    if (Presets[i] == tint) dc.DrawEllipse(null, Ring, p, 11, 11);
                }
            }
            void PaintSlider(DrawingContext dc)
            {
                var rail = new Rect(3, 6, 246, 12);
                dc.DrawRoundedRectangle(Checks, null, rail, 6, 6);
                var clear = tint; clear.A = 0;
                dc.DrawRoundedRectangle(new LinearGradientBrush(tint, clear, 0), Edge, rail, 6, 6);
                var p = new Point(8 + 236 * transparency / 100.0, 12);
                dc.DrawEllipse(Art.White, Shadow, p, 7.5, 7.5);
                dc.DrawEllipse(null, Ring, p, 7.5, 7.5);
                dc.DrawEllipse(new SolidColorBrush(tint), null, p, 4, 4);
            }
        }
    }
}
