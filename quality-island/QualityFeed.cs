using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace QualityIsland
{
    internal static class ApiHttp
    {
        // .NET Framework does not pick up the HTTP(S)_PROXY environment variables itself.
        internal static HttpClient Create(int timeoutSeconds)
        {
            var handler = new HttpClientHandler {
                UseCookies = false, UseProxy = true,
                AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate
            };
            string configured = Environment.GetEnvironmentVariable("HTTPS_PROXY");
            if (string.IsNullOrWhiteSpace(configured)) configured = Environment.GetEnvironmentVariable("HTTP_PROXY");
            Uri proxy;
            if (Uri.TryCreate(configured, UriKind.Absolute, out proxy) && proxy.Scheme == Uri.UriSchemeHttp)
                handler.Proxy = new WebProxy(proxy, true);
            return new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(timeoutSeconds) };
        }
    }

    internal sealed class QualityFeed : IDisposable
    {
        sealed class Summary
        {
            public int? passed { get; set; }
            public int? judged { get; set; }
            public int? failed { get; set; }
            public int? in_progress { get; set; }
            public int? concurrency_max { get; set; }
            public double? pass_rate_pct { get; set; }
            public QualityTier quality_tier { get; set; }
            public bool dollar_active { get; set; }
            public Dollars dollar_v1 { get; set; }
            public bool spend_rate { get; set; }
            internal bool ByAmount { get { return dollar_active || (dollar_v1 != null && dollar_v1.mode == "active"); } }
        }
        sealed class Dollars
        {
            public string mode { get; set; }
            public bool ready { get; set; }
            public Amounts window_nano { get; set; }
        }
        sealed class Amounts { public long? G { get; set; } public long? D { get; set; } }
        sealed class Quality { public Summary summary { get; set; } }
        sealed class Status { public Model[] models { get; set; } }
        sealed class Model { public string name { get; set; } public Dictionary<string, TierStatus> tiers { get; set; } }
        sealed class TierStatus { public double? degraded_1h { get; set; } }
        sealed class Profile { public Login ls { get; set; } }
        sealed class Login { public string auth_token { get; set; } }

        sealed class Http401Exception : Exception { }

        sealed class Slot
        {
            internal string file;
            internal bool reading, unauthorized;
            internal Summary data;
            DateTime stamp;
            long length;
            string token;

            internal string Token()
            {
                if (string.IsNullOrWhiteSpace(file)) return null;
                var info = new FileInfo(file);
                if (token == null || info.LastWriteTimeUtc != stamp || info.Length != length)
                {
                    var profile = new JavaScriptSerializer().Deserialize<Profile>(File.ReadAllText(file));
                    if (profile == null || profile.ls == null || string.IsNullOrWhiteSpace(profile.ls.auth_token))
                        throw new InvalidDataException("Account authorization unavailable");
                    token = profile.ls.auth_token;
                    stamp = info.LastWriteTimeUtc;
                    length = info.Length;
                }
                return token;
            }
        }

        static readonly string[] Priority = { "S", "A", "B", "C", "D", "NEW" };
        readonly HttpClient client = ApiHttp.Create(8);
        internal string AuthNotice { get; private set; }
        internal bool NeedsLogin { get { return AuthNotice != null; } }

        string DescribeUnauthorized()
        {
            int index = Array.FindIndex(slots, s => s.unauthorized);
            if (index < 0) return null;
            const string prefix = "质量接口 401 · ";
            if (slots.Length == 1) return prefix + "授权未通过";
            if (slots.Length == 2 && slots[0].unauthorized && slots[1].unauthorized)
                return prefix + "两个账号均未通过授权";
            var accounts = new List<string>();
            for (int i = index; i < slots.Length; i++)
                if (slots[i].unauthorized) accounts.Add((i + 1).ToString());
            return prefix + "账号 " + string.Join("、", accounts) + " 授权未通过";
        }

        readonly string qualityUrl, statusUrl, model;
        readonly Slot[] slots;
        readonly Action<Sample> publish;
        readonly Action<int> sampleUsage;
        readonly object sync = new object();
        readonly Timer timer;
        readonly Stopwatch clock = Stopwatch.StartNew();
        long lastStart = -1;
        int step, next;
        bool closed;
        Dictionary<string, TierStatus> statuses;

        internal QualityFeed(string qualityUrl, string statusUrl, string model, string[] authFiles,
            Action<Sample> publish, Action<int> sampleUsage)
        {
            this.qualityUrl = qualityUrl; this.statusUrl = statusUrl; this.model = model;
            this.publish = publish; this.sampleUsage = sampleUsage;
            slots = Array.ConvertAll(authFiles, path => new Slot { file = path });
            client.DefaultRequestHeaders.Accept.ParseAdd("application/json");
            client.DefaultRequestHeaders.UserAgent.ParseAdd("QualityIsland/1.0");
            client.DefaultRequestHeaders.CacheControl = new CacheControlHeaderValue { NoStore = true };
            timer = new Timer(Tick, null, Timeout.Infinite, Timeout.Infinite);
        }

        // A single clock staggers the accounts. A slow request occupies only its own slot.
        internal void Interval(int seconds)
        {
            lock (sync)
            {
                if (closed) return;
                step = seconds * 1000 / slots.Length;
                timer.Change(step > 0 ? Remaining() : Timeout.Infinite, Timeout.Infinite);
            }
        }
        int Remaining()
        {
            return lastStart < 0 ? 0 : (int)Math.Max(0, lastStart + step - clock.ElapsedMilliseconds);
        }
        void Tick(object unused)
        {
            int index;
            Slot slot;
            lock (sync)
            {
                if (closed || step <= 0) return;
                int delay = Remaining();
                if (delay > 0) { timer.Change(delay, Timeout.Infinite); return; }
                lastStart = clock.ElapsedMilliseconds;
                timer.Change(step, Timeout.Infinite);
                index = next;
                next = (index + 1) % slots.Length;
                slot = slots[index];
                if (slot.reading) slot = null;
                else slot.reading = true;
            }
            sampleUsage(index);
            if (slot != null) Read(slot, index == slots.Length - 1);
        }

        async Task<T> Get<T>(string url, string token, CancellationToken cancel)
        {
            using (var request = new HttpRequestMessage(HttpMethod.Get, url))
            {
                if (token != null) request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
                using (var response = await client.SendAsync(request, cancel).ConfigureAwait(false))
                {
                    if (response.StatusCode == HttpStatusCode.Unauthorized) throw new Http401Exception();
                    response.EnsureSuccessStatusCode();
                    var text = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
                    return new JavaScriptSerializer().Deserialize<T>(text);
                }
            }
        }
        async Task<Dictionary<string, TierStatus>> Statuses()
        {
            if (string.IsNullOrWhiteSpace(statusUrl) || string.IsNullOrWhiteSpace(model)) return null;
            try
            {
                using (var timeout = new CancellationTokenSource(2500))
                {
                    var result = await Get<Status>(statusUrl, null, timeout.Token).ConfigureAwait(false);
                    if (result != null && result.models != null)
                        foreach (var item in result.models)
                            if (item.name == model && item.tiers != null)
                                return new Dictionary<string, TierStatus>(item.tiers, StringComparer.OrdinalIgnoreCase);
                }
            }
            catch (Exception e) { Debug.WriteLine(e.Message); }
            return null;
        }
        async void Read(Slot slot, bool refreshStatus)
        {
            var pending = refreshStatus ? Statuses() : null;
            bool unauthorized = false;
            Summary summary = null;
            try
            {
                var data = await Get<Quality>(qualityUrl, slot.Token(), CancellationToken.None).ConfigureAwait(false);
                if (data != null && data.summary != null && data.summary.passed.HasValue && data.summary.judged.HasValue)
                    summary = data.summary;
            }
            catch (Http401Exception) { unauthorized = true; }
            catch (Exception e) { Debug.WriteLine(e.Message); }
            var tiers = pending == null ? null : await pending.ConfigureAwait(false);
            lock (sync)
            {
                slot.reading = false;
                if (closed) return;
                if (refreshStatus) statuses = tiers;
                slot.data = summary;
                slot.unauthorized = unauthorized;
                if (step == 0) return;
                // The other account may still be offline when an authorization recovers.
                string previous = AuthNotice;
                AuthNotice = DescribeUnauthorized();
                if (summary != null && Array.TrueForAll(slots, item => item.data != null))
                    publish(Combine());
                else if (summary == null || AuthNotice != previous)
                    publish(null);
            }
        }

        double? PassRate(int passed, int judged)
        {
            var first = slots[0].data;
            if (!first.ByAmount)
            {
                if (slots.Length == 1 && first.pass_rate_pct.HasValue) return first.pass_rate_pct;
                if (judged == 0 || Array.Exists(slots, s => s.data.ByAmount || s.data.spend_rate)) return null;
                return Math.Round(passed * 1000.0 / judged, MidpointRounding.AwayFromZero) / 10;
            }

            // Each account has its own rolling window. Sum raw nano-USD before
            // dividing: neither the per-account percentages nor session counts are weights.
            decimal good = 0, assessed = 0;
            foreach (var slot in slots)
            {
                var d = slot.data.dollar_v1;
                if (!slot.data.ByAmount || d == null || !d.ready || d.window_nano == null) return null;
                var w = d.window_nano;
                if (!w.D.HasValue) return null;
                if (slots.Length == 1 && w.D > 0 && first.pass_rate_pct.HasValue)
                    return Math.Floor(first.pass_rate_pct.Value * 10) / 10;
                if (!w.G.HasValue) return null;
                good += w.G.Value; assessed += w.D.Value;
            }
            return assessed > 0 ? (double)(Math.Floor(good * 1000m / assessed) / 10m) : (double?)null;
        }

        Sample Combine()
        {
            int passed = 0, judged = 0;
            int? failed = 0, progress = 0, cap = 0;
            double? spent = 0, target = 0;
            string[] ranks = new string[slots.Length];
            string best = null;
            int priority = int.MaxValue;
            for (int i = 0; i < slots.Length; i++)
            {
                var s = slots[i].data;
                passed += s.passed.Value; judged += s.judged.Value;
                failed += s.failed; progress += s.in_progress;
                var tier = s.quality_tier ?? new QualityTier();
                cap += s.concurrency_max ?? tier.concurrency;
                spent += tier.spent_in_window; target += tier.step_usd;
                string rank = (tier.tier ?? "").Trim().ToUpperInvariant();
                ranks[i] = rank.Length > 0 ? rank : "—";
                if (rank.Length == 0) continue;
                int index = Array.IndexOf(Priority, rank);
                if (index < 0) index = Priority.Length;
                if (index < priority) { best = rank; priority = index; }
            }
            QualityTier result = null;
            if (best != null)
            {
                double? rate = slots.Length == 1 ? slots[0].data.quality_tier.degraded_1h_pct : null;
                TierStatus match;
                if (statuses != null && statuses.TryGetValue(best, out match) && match != null && match.degraded_1h.HasValue)
                    rate = Math.Round(match.degraded_1h.Value * 1000, MidpointRounding.AwayFromZero) / 10;
                result = new QualityTier { tier = best, label = string.Join("+", ranks), spent_in_window = spent,
                    step_usd = target, degraded_1h_pct = rate };
            }
            return new Sample { synced_at = DateTime.UtcNow.ToString("o"), passed = passed, judged = judged,
                failed = failed, in_progress = progress, concurrency_max = cap, quality_tier = result,
                pass_rate_pct = PassRate(passed, judged) };
        }

        public void Dispose()
        {
            lock (sync)
            {
                if (closed) return;
                closed = true;
                timer.Dispose();
            }
            client.Dispose();
        }
    }
}
