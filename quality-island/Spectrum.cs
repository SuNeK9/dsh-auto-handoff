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

            // Vortex centres advance by at least 1.5 - 2*.38. Both edges
            // therefore stay ordered even with the full .38 radius variation.
            for (int n = 0; n < currents.Length; ++n)
            {
                double phase = 2.43 * n;
                double cx = .38 + 1.5 * n + .38 * Math.Sin(phase + .62 * time + .025 * x);
                double cy = .34 * Math.Sin(1.6 * phase - .84 * time + .024 * y);
                double radius = 1.03 + .19 * Math.Cos(phase + .5 * time);
                double spin = (n % 2 == 0 ? 1 : -1) * (3.35 + 2.03 * Math.Sin(phase + time + .033 * z));
                currents[n] = new Current { X = cx, Y = cy, Radius = radius, Inv = 1 / (radius * radius), Spin = spin };
            }
            double drift = .87 * time + .024 * y, tide = .54 * time - .019 * z;
            int first = 0;
            for (int i = 0; i < Width; ++i)
            {
                double column = (i + .5) * Span / Width;
                while (first < currents.Length && column - currents[first].X > currents[first].Radius) ++first;
                for (int j = 0; j < Height; ++j)
                {
                    double a = column, b = (j + .5) / Height - .5;
                    // Recheck the deflected position after each twist, not the original column.
                    for (int n = first; n < currents.Length; ++n)
                    {
                        double du = a - currents[n].X;
                        if (du < -currents[n].Radius) break;
                        if (du > currents[n].Radius) continue;
                        double dv = (b - currents[n].Y) * 1.55;
                        double weight = 1 - (du * du + dv * dv) * currents[n].Inv;
                        if (weight <= 0) continue;
                        double angle = currents[n].Spin * weight * weight * weight;
                        double c = Math.Cos(angle), s = Math.Sin(angle);
                        a = currents[n].X + du * c - dv * s;
                        b = currents[n].Y + (du * s + dv * c) / 1.55;
                    }
                    pixels[j * Width + i] = Dye(a, b, drift, tide);
                }
            }
            image.WritePixels(new Int32Rect(0, 0, Width, Height), pixels, Width * 4, 0);
        }

        struct Current { public double X, Y, Radius, Inv, Spin; }
        readonly Current[] currents = new Current[7];
        int Dye(double a, double b, double drift, double tide)
        {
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
            return (r << 16) | (g << 8) | blue;
        }
    }
}
