using System;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace QualityIsland
{
    internal sealed class Spectrum
    {
        // Work in units of ribbon height. Oversample the folded strip, not the desktop.
        const int Width = 308, Height = 32;
        const double Span = Island.FoldWidth / Island.FoldHeight;
        readonly WriteableBitmap image = new WriteableBitmap(Width, Height, 96, 96, PixelFormats.Bgr32, null);
        readonly int[] pixels = new int[Width * Height];
        readonly ImageBrush brush;
        internal Brush Brush { get { return brush; } }

        static readonly int[] colors = { 0xFF376D, 0xFF7738, 0xFFDB46, 0xA2F342, 0x24EC94, 0x13E7DB,
            0x19BDFF, 0x4070FF, 0x8040FF, 0xCC3AFF, 0xFF3FB3, 0xFF376D };
        readonly int[] palette = new int[1024];
        double x = -7.1, y = -8.2, z = 23.8, offset, remainder, time;

        internal Spectrum()
        {
            brush = new ImageBrush(image) { Stretch = Stretch.Fill };
            for (int i = 0; i < palette.Length; ++i)
            {
                double p = i * (colors.Length - 1.0) / palette.Length;
                int a = colors[(int)p], b = colors[(int)p + 1];
                for (int shift = 0; shift < 24; shift += 8)
                {
                    int first = (a >> shift) & 255, last = (b >> shift) & 255;
                    palette[i] |= (int)(first + (last - first) * (p - (int)p)) << shift;
                }
            }
            Advance(0);
        }

        internal void Advance(double seconds)
        {
            // Fixed-step Lorenz flow perturbs the currents without jumping between frames.
            double dt = Math.Min(.1, seconds);
            time += dt;
            remainder += dt * .19;
            const double step = .003;
            while (remainder >= step)
            {
                double dx = 10 * (y - x), dy = x * (28 - z) - y, dz = x * y - (8.0 / 3) * z;
                x += dx * step; y += dy * step; z += dz * step;
                offset += (.23 + .032 * x) * step;
                remainder -= step;
            }

            // Trace the dye backwards through moving, counter-rotating eddies. The
            // cubic falloff joins each vortex to the surrounding current smoothly.
            for (int i = 0; i < Width; ++i)
                for (int j = 0; j < Height; ++j)
                {
                    int k = j * Width + i;
                    u[k] = (i + .5) * Span / Width;
                    v[k] = (j + .5) / Height - .5;
                }
            for (int n = 0; n < 7; ++n)
            {
                double phase = 2.43 * n;
                double cx = .38 + 1.5 * n + .38 * Math.Sin(phase + .62 * time + .025 * x);
                double cy = .34 * Math.Sin(1.6 * phase - .84 * time + .024 * y);
                double radius = 1.03 + .19 * Math.Cos(phase + .5 * time);
                double spin = (n % 2 == 0 ? 1 : -1) * (3.35 + 2.03 * Math.Sin(phase + time + .033 * z));
                Twist(cx, cy, radius, spin);
            }
            double drift = .87 * time + .024 * y, tide = .54 * time - .019 * z;
            for (int k = 0; k < pixels.Length; ++k)
            {
                double a = u[k], b = v[k];
                double stream = b + .19 * Math.Sin(2.34 * a + 2.1 * b - drift)
                    + .076 * Math.Sin(4.6 * a - 3 * b + tide);
                double hue = .88 + .122 * a + .39 * stream - offset + .049 * Math.Sin(3.3 * a + 7 * stream + tide);
                int rgb = palette[(int)((hue - Math.Floor(hue)) * 1024) & 1023];
                // A narrow highlight follows the folds of the dye, not the screen edges.
                double light = .5 + .5 * Math.Cos(13 * stream + 1.7 * a - drift);
                double shine = light * light * light * .36;
                double gain = (.79 + .21 * light) * (1 - shine);
                int r = (int)((rgb >> 16) * gain + 255 * shine);
                int g = (int)(((rgb >> 8) & 255) * gain + 255 * shine);
                int blue = (int)((rgb & 255) * gain + 255 * shine);
                pixels[k] = (r << 16) | (g << 8) | blue;
            }
            image.WritePixels(new Int32Rect(0, 0, Width, Height), pixels, Width * 4, 0);
        }

        readonly double[] u = new double[Width * Height], v = new double[Width * Height];
        void Twist(double cx, double cy, double radius, double spin)
        {
            double inv = 1 / (radius * radius);
            for (int k = 0; k < u.Length; ++k)
            {
                double du = u[k] - cx;
                if (du < -radius || du > radius) continue;
                double dv = (v[k] - cy) * 1.55;
                double weight = 1 - (du * du + dv * dv) * inv;
                if (weight <= 0) continue;
                double angle = spin * weight * weight * weight;
                double c = Math.Cos(angle), s = Math.Sin(angle);
                u[k] = cx + du * c - dv * s;
                v[k] = cy + (du * s + dv * c) / 1.55;
            }
        }
    }
}
