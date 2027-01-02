using System;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;

namespace QualityIsland
{
    // Only this backing layer is translucent. Its rim, reflection and shadow
    // follow the capsule during expansion without dimming any foreground ink.
    internal sealed class GlassPane : Border
    {
        static readonly Pen Rim = Art.Line(Art.Vertical("#EBFFFFFF", "#46DAEDFF", "#9ECEDEFA"), 1.25);
        static readonly Pen Inner = Art.Line(Art.Vertical("#60FFFFFF", "#04FFFFFF", "#39344466"), 1);
        static readonly Brush Sheen = MakeSheen();
        Brush body;
        internal Color Tint { get; private set; }
        internal int Transparency { get; private set; }
        internal double Alpha { get { return Math.Max(1.0 / 255, 1 - Transparency / 100.0); } }

        static Brush MakeSheen()
        {
            var light = new LinearGradientBrush { StartPoint = new Point(0, .05), EndPoint = new Point(1, .95) };
            light.GradientStops.Add(new GradientStop(Art.ColorOf("#35FFFFFF"), 0));
            light.GradientStops.Add(new GradientStop(Art.ColorOf("#03FFFFFF"), .27));
            light.GradientStops.Add(new GradientStop(Art.ColorOf("#19FFFFFF"), .46));
            light.GradientStops.Add(new GradientStop(Art.ColorOf("#04FFFFFF"), .53));
            light.GradientStops.Add(new GradientStop(Art.ColorOf("#00FFFFFF"), .8));
            light.GradientStops.Add(new GradientStop(Art.ColorOf("#2BFFFFFF"), 1));
            light.Freeze();
            return light;
        }
        internal GlassPane() { Set(Art.ColorOf("#435167"), 28); }
        internal void Set(Color tint, int transparency)
        {
            Transparency = Math.Max(0, Math.Min(100, transparency));
            if (body != null && tint == Tint) return;
            Tint = tint;
            // Compress bright palette colours into a tinted glass base behind white type.
            var gradient = new LinearGradientBrush { StartPoint = new Point(.5, 0), EndPoint = new Point(.5, 1) };
            gradient.GradientStops.Add(new GradientStop(Shade(.68, 54), 0));
            gradient.GradientStops.Add(new GradientStop(Shade(.57, 23), .08));
            gradient.GradientStops.Add(new GradientStop(Shade(.48, 10), .38));
            gradient.GradientStops.Add(new GradientStop(Shade(.39, 8), .84));
            gradient.GradientStops.Add(new GradientStop(Shade(.50, 14), .97));
            gradient.GradientStops.Add(new GradientStop(Shade(.52, 36), 1));
            gradient.Freeze();
            body = gradient;
            InvalidateVisual();
        }
        Color Shade(double factor, int white)
        {
            double luminance = Tint.R * .21 + Tint.G * .72 + Tint.B * .07;
            factor *= 1 / (1 + Math.Max(0, luminance - 86) / 145);
            return Color.FromRgb((byte)(Tint.R * factor + white), (byte)(Tint.G * factor + white), (byte)(Tint.B * factor + white));
        }
        protected override void OnRender(DrawingContext dc)
        {
            double w = ActualWidth, h = ActualHeight;
            if (h < 5 || w < 5) return;
            var capsule = new Rect(.75, .75, w - 1.5, h - 1.5);
            double radius = capsule.Height / 2;
            dc.DrawRoundedRectangle(body, null, capsule, radius, radius);
            dc.DrawRoundedRectangle(Sheen, Rim, capsule, radius, radius);
            capsule.Inflate(-1.45, -1.45);
            dc.DrawRoundedRectangle(null, Inner, capsule, radius - 1.45, radius - 1.45);
        }
    }
}
