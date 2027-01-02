using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using Microsoft.Win32;
using System.Runtime.InteropServices;

namespace QualityIsland
{
    public sealed class Sample
    {
        public string kind { get; set; }
        public int accountIndex { get; set; }
        public string synced_at { get; set; }
        public int? passed { get; set; }
        public int? judged { get; set; }
        public int? failed { get; set; }
        public int? in_progress { get; set; }
        public int? concurrency_max { get; set; }
        public double? pass_rate_pct { get; set; }
        public QualityTier quality_tier { get; set; }
    }

    public sealed class QualityTier
    {
        public string tier { get; set; }
        public string label { get; set; }
        public double? degraded_1h_pct { get; set; }
        public double? spent_in_window { get; set; }
        public double? step_usd { get; set; }
    }

    // Local activity should update even while the quality page is loading.
    internal sealed class BusyFeed
    {
        sealed class Provider { public string id { get; set; } public int busy { get; set; } }
        sealed class OnlineSessions
        {
            public int? totalBusy { get; set; }
            public int? totalSessions { get; set; }
            public Provider[] providers { get; set; }
        }
        static readonly HttpClient client = new HttpClient(new HttpClientHandler { UseProxy = false }) {
            Timeout = TimeSpan.FromSeconds(3)
        };
        readonly string endpoint;
        readonly string[] ids;
        readonly Action<int?, int?> publish;
        CancellationTokenSource polling;

        internal BusyFeed(string endpoint, string[] ids, Action<int?, int?> publish)
        {
            this.endpoint = endpoint; this.ids = ids; this.publish = publish;
        }

        async Task<OnlineSessions> ReadAsync(JavaScriptSerializer json, CancellationToken token)
        {
            using (var response = await client.GetAsync(endpoint, token).ConfigureAwait(false))
            {
                response.EnsureSuccessStatusCode();
                var text = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
                var data = json.Deserialize<OnlineSessions>(text);
                // Filtering only affects live concurrency. The gateway already
                // supplies its three-minute online session count in totalSessions.
                if (data != null && data.providers != null && ids != null && ids.Length > 0)
                {
                    int busy = 0;
                    foreach (var provider in data.providers)
                        if (Array.IndexOf(ids, provider.id) >= 0) busy += provider.busy;
                    data.totalBusy = busy;
                }
                return data;
            }
        }

        internal async void SetActive(bool active)
        {
            if (string.IsNullOrWhiteSpace(endpoint) || active == (polling != null)) return;
            if (!active)
            {
                polling.Cancel();
                polling = null;
                return;
            }
            using (var current = new CancellationTokenSource())
            {
                polling = current;
                var token = current.Token;
                var json = new JavaScriptSerializer();
                while (!token.IsCancellationRequested)
                {
                    var next = Task.Delay(1000, token);
                    OnlineSessions data = null;
                    try { data = await ReadAsync(json, token); }
                    catch (Exception e) { Debug.WriteLine(e.Message); }
                    if (token.IsCancellationRequested) return;
                    publish(data == null ? null : data.totalBusy, data == null ? null : data.totalSessions);
                    try { await next; }
                    catch (OperationCanceledException) { return; }
                }
            }
        }
    }

    // The browser owns the quality sampling clock. Keep reading even with the island folded.
    internal static class Feed
    {
        static NamedPipeServerStream connectedPipe;
        static string pageUrl;
        static int seconds;
        static readonly object sync = new object();
        internal static void Interval(int value)
        {
            lock (sync)
            {
                seconds = value;
                if (connectedPipe == null) return;
                string message = new JavaScriptSerializer().Serialize(new { pageUrl, seconds });
                var bytes = Encoding.UTF8.GetBytes(message + "\n");
                try { connectedPipe.Write(bytes, 0, bytes.Length); }
                catch (IOException) { connectedPipe = null; }
                catch (InvalidOperationException) { connectedPipe = null; }
            }
        }

        internal static void Start(string qualityPage, Action<Sample> publish, Action<int> sampleUsage)
        {
            pageUrl = qualityPage;
            int owner = Process.GetCurrentProcess().Id;
            string file = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "feed.mjs");
            string url = new Uri(file).AbsoluteUri.Replace("'", "%27");
            var start = new ProcessStartInfo {
                FileName = "ego-browser.exe",
                Arguments = "nodejs -e \"globalThis.islandOwner=" + owner + ";await import('" + url + "')\"",
                WorkingDirectory = Path.GetDirectoryName(file),
                UseShellExecute = false, CreateNoWindow = true
            };
            var json = new JavaScriptSerializer();
            Task.Run(async () => {
                for (;;)
                {
                    try
                    {
                        using (var pipe = new NamedPipeServerStream("quality-island-" + owner, PipeDirection.InOut,
                            1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous))
                        using (var browser = new Process { StartInfo = start, EnableRaisingEvents = true })
                        {
                            var exit = new TaskCompletionSource<bool>();
                            browser.Exited += (s, e) => exit.TrySetResult(true);
                            var connected = pipe.WaitForConnectionAsync();
                            browser.Start();
                            if (await Task.WhenAny(connected, exit.Task) == connected)
                            {
                                await connected;
                                lock (sync) { connectedPipe = pipe; Interval(seconds); }
                                using (var reader = new StreamReader(pipe, Encoding.UTF8))
                                {
                                    string line;
                                    while ((line = await reader.ReadLineAsync()) != null)
                                    {
                                        var sample = json.Deserialize<Sample>(line);
                                        if (sample != null && sample.kind == "usage") sampleUsage(sample.accountIndex);
                                        else publish(sample != null && sample.judged.HasValue ? sample : null);
                                    }
                                }
                            }
                        }
                    }
                    catch (Exception e) { Debug.WriteLine(e.Message); }
                    finally { lock (sync) connectedPipe = null; }
                    publish(null);
                    await Task.Delay(5000);
                }
            });
        }
    }

    internal sealed class DesktopWindow : Window
    {
        [DllImport("user32.dll")]
        static extern int GetWindowLong(IntPtr handle, int index);
        [DllImport("user32.dll")]
        static extern int SetWindowLong(IntPtr handle, int index, int style);
        [DllImport("user32.dll")]
        static extern short GetAsyncKeyState(int key);
        struct ScreenPoint { public int X, Y; }
        [DllImport("user32.dll")]
        static extern bool GetCursorPos(out ScreenPoint point);
        [DllImport("user32.dll")]
        static extern IntPtr WindowFromPoint(ScreenPoint point);
        [DllImport("user32.dll")]
        static extern bool SetCursorPos(int x, int y);

        // A layered window with WS_EX_TRANSPARENT passes mouse input to other applications.
        void EnablePinInput(IntPtr hwnd)
        {
            const int ExStyle = -20, Transparent = 0x20, Alt = 0x12;
            var poll = new System.Windows.Threading.DispatcherTimer { Interval = TimeSpan.FromMilliseconds(16) };
            bool transparent = false;
            Action update = () => {
                bool passThrough = poll.IsEnabled && GetAsyncKeyState(Alt) >= 0;
                if (passThrough == transparent) return;
                int style = GetWindowLong(hwnd, ExStyle);
                ScreenPoint pt;
                bool refresh = GetCursorPos(out pt) && (!passThrough || WindowFromPoint(pt) == hwnd);
                SetWindowLong(hwnd, ExStyle, passThrough ? style | Transparent : style & ~Transparent);
                transparent = passThrough;
                // Changing WS_EX_TRANSPARENT alone doesn't send WM_SETCURSOR
                // until the next mouse move. Hit-test on the non-transparent side.
                if (refresh && (passThrough || WindowFromPoint(pt) == hwnd) &&
                    System.Windows.Input.Mouse.Captured == null && GetAsyncKeyState(1) >= 0 && GetAsyncKeyState(2) >= 0)
                    SetCursorPos(pt.X, pt.Y);
            };
            poll.Tick += (s, e) => update();
            island.PinChanged += pinned => { poll.IsEnabled = pinned; update(); };
            Closed += (s, e) => poll.Stop();
        }

        readonly Island island = new Island();
        readonly string sizeFile = Path.Combine(Sources.Folder, "scale.txt");
        readonly ScaleTransform scale = new ScaleTransform();

        [STAThread]
        static void Main()
        {
            bool first;
            using (var instance = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\QualityIsland.Desktop", out first))
            {
                if (!first) { instance.Set(); return; }
                System.Net.ServicePointManager.SecurityProtocol |= System.Net.SecurityProtocolType.Tls12;
                System.Net.ServicePointManager.DefaultConnectionLimit = 8;
                var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
                var sources = Sources.Load();
                if (sources == null) { app.Shutdown(); return; }
                var win = new DesktopWindow(sources);
                app.MainWindow = win;
                app.ShutdownMode = ShutdownMode.OnMainWindowClose;
                var watch = ThreadPool.RegisterWaitForSingleObject(instance,
                    (o, timeout) => win.Dispatcher.BeginInvoke(new Action(win.island.Reveal)), null, -1, false);
                app.Run(win);
                watch.Unregister(null);
            }
        }

        DesktopWindow(Sources sources)
        {
            Title = "质量灵动岛";
            var options = AccountSettings.Load();
            island.Dual = options.accounts != null && options.accounts.Length > 1;
            island.HasBusyFeed = !string.IsNullOrWhiteSpace(sources.BusyUrl);
            WindowStyle = WindowStyle.None;
            ResizeMode = ResizeMode.NoResize;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            ShowInTaskbar = false;
            ShowActivated = false;
            Topmost = true;
            string pinnedFile = Path.Combine(Path.GetDirectoryName(sizeFile), "scale-pinned.txt");
            int percent;
            if (File.Exists(sizeFile) && int.TryParse(File.ReadAllText(sizeFile), out percent)) island.UnpinnedPercent = percent;
            island.PinnedPercent = File.Exists(pinnedFile) && int.TryParse(File.ReadAllText(pinnedFile), out percent)
                ? percent : island.UnpinnedPercent;
            scale.ScaleX = scale.ScaleY = island.UnpinnedPercent / 100.0;
            island.HorizontalAlignment = HorizontalAlignment.Center;
            island.VerticalAlignment = VerticalAlignment.Top;
            island.RenderTransformOrigin = new Point(.5, 0);
            island.RenderTransform = scale;
            var stage = new Grid { Width = island.Width * Island.MaxSize / 100.0, Height = island.Height * Island.MaxSize / 100.0 };
            stage.Children.Add(island);
            Content = new Viewbox { Child = stage, Stretch = Stretch.Uniform };
            string glassFile = Path.Combine(Path.GetDirectoryName(sizeFile), "glass.txt");
            if (File.Exists(glassFile))
            {
                string[] tokens = File.ReadAllText(glassFile).Split(' ');
                int rgb, transparency;
                if (tokens.Length == 2 && int.TryParse(tokens[0], System.Globalization.NumberStyles.HexNumber,
                    System.Globalization.CultureInfo.InvariantCulture, out rgb) && int.TryParse(tokens[1], out transparency))
                    island.SetGlass(Color.FromRgb((byte)(rgb >> 16), (byte)(rgb >> 8), (byte)rgb), transparency);
            }
            island.GlassSelected += (tint, transparency) => {
                Directory.CreateDirectory(Path.GetDirectoryName(glassFile));
                File.WriteAllText(glassFile, string.Format("{0:X2}{1:X2}{2:X2} {3}", tint.R, tint.G, tint.B, transparency));
            };
            string intervalFile = Path.Combine(Path.GetDirectoryName(sizeFile), "interval.txt");
            int seconds;
            if (File.Exists(intervalFile) && int.TryParse(File.ReadAllText(intervalFile), out seconds)) island.Seconds = seconds;
            string collapseFile = Path.Combine(Path.GetDirectoryName(sizeFile), "collapse-ms.txt");
            int collapseMs;
            if (File.Exists(collapseFile) && int.TryParse(File.ReadAllText(collapseFile), out collapseMs)) island.CollapseMs = collapseMs;
            island.CollapseSelected += value => {
                Directory.CreateDirectory(Path.GetDirectoryName(sizeFile));
                File.WriteAllText(collapseFile, value.ToString());
            };
            island.SizeSelected += () => {
                Directory.CreateDirectory(Path.GetDirectoryName(sizeFile));
                File.WriteAllText(sizeFile, island.UnpinnedPercent.ToString());
                File.WriteAllText(pinnedFile, island.PinnedPercent.ToString());
            };
            island.ScaleChanged += ResizeIsland;
            island.RefreshChanged += Feed.Interval;
            island.IntervalSelected += value => {
                Directory.CreateDirectory(Path.GetDirectoryName(sizeFile));
                File.WriteAllText(intervalFile, value.ToString());
            };
            Place();
            SourceInitialized += (s, e) => {
                IntPtr hwnd = new WindowInteropHelper(this).Handle;
                // Tool window, no activation: opening the island shouldn't interrupt typing.
                SetWindowLong(hwnd, -20, GetWindowLong(hwnd, -20) | 0x80 | 0x08000000);
                EnablePinInput(hwnd);
            };
            var providerIds = options.providerIds;
            var names = options.accounts == null ? new string[0] : Array.ConvertAll(options.accounts, a => a.name);
            var usageFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, options.providersFile ?? "providers.json");
            string quality = "正在同步…", limit = "—", spending = "—";
            int? concurrency = null, sessions = null;
            Action updateTitle = () => Title = (island.Dual ? "双号合计 · " : "") + "质量灵动岛  " + quality
                + "  实时 / 最高 / 上限 " + (concurrency.HasValue ? concurrency.ToString() : "—")
                + "/" + (sessions.HasValue ? sessions.ToString() : "—") + "/" + limit + "  总消费 " + spending;
            var activity = new BusyFeed(sources.BusyUrl, providerIds, (count, online) => {
                if (concurrency == count && sessions == online) return;
                if (concurrency != count) island.UpdateBusy(count);
                if (sessions != online) island.UpdateSessions(online);
                concurrency = count; sessions = online;
                updateTitle();
            });
            var usage = new UsageFeed(options.usageUrl, usageFile, providerIds, names, amount =>
                Dispatcher.BeginInvoke(new Action(() => {
                    spending = amount > 0 ? amount.Value.ToString(System.Globalization.CultureInfo.InvariantCulture) + "$" : "—";
                    island.UpdateUsage(amount);
                    updateTitle();
                })));
            island.RefreshChanged += value => activity.SetActive(value > 0);
            SystemEvents.DisplaySettingsChanged += Reposition;
            Closed += (s, e) => {
                activity.SetActive(false);
                SystemEvents.DisplaySettingsChanged -= Reposition;
            };
            Loaded += (s, e) => {
                island.Reveal();
                Feed.Start(sources.QualityPage, sample => Dispatcher.BeginInvoke(new Action(() => {
                    island.Update(sample);
                    quality = sample == null ? "等待重新连接" : string.Format(
                        "合格率 {0:0.0}%  合格/已判 {1}/{2}  未通过 {3}  判定中 {4}  {5:HH:mm:ss}",
                        sample.pass_rate_pct, sample.passed, sample.judged, sample.failed, sample.in_progress, DateTime.Now);
                    if (sample != null)
                    {
                        limit = sample.concurrency_max.HasValue ? sample.concurrency_max.Value.ToString() : "—";
                        var tier = sample.quality_tier;
                        if (tier != null && !string.IsNullOrWhiteSpace(tier.tier))
                            quality += "  " + (tier.label ?? tier.tier) + "档 1h降智率 " + (tier.degraded_1h_pct.HasValue
                                ? tier.degraded_1h_pct.Value.ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + "%" : "—");
                    }
                    updateTitle();
                })), async index => await usage.Sample(index).ConfigureAwait(false));
            };
        }

        void ResizeIsland(int percent, bool animate)
        {
            double target = percent / 100.0;
            double start = scale.ScaleX;
            scale.ScaleX = scale.ScaleY = target;
            var tween = animate ? new DoubleAnimation(start, target, TimeSpan.FromSeconds(.3)) {
                EasingFunction = new CubicEase { EasingMode = EasingMode.EaseOut }, FillBehavior = FillBehavior.Stop
            } : null;
            scale.BeginAnimation(ScaleTransform.ScaleXProperty, tween);
            scale.BeginAnimation(ScaleTransform.ScaleYProperty, tween);
        }

        void Place()
        {
            double w = SystemParameters.PrimaryScreenWidth;
            var stage = (Grid)((Viewbox)Content).Child;
            Width = Math.Min(w, stage.Width);
            Height = Width * stage.Height / stage.Width;
            Top = 0;
            Left = (w - Width) / 2;
        }
        void Reposition(object sender, EventArgs e) { Dispatcher.BeginInvoke(new Action(Place)); }
    }
}
