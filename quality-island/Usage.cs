using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace QualityIsland
{
    // Called by the pipe reader, never the WPF dispatcher. Each account has its
    // own in-flight slot; all requests share the desktop's system-proxy HTTP pool.
    internal sealed class UsageFeed
    {
        sealed class KeyEntry { public string name { get; set; } public string key { get; set; } }
        sealed class Provider
        {
            public string id { get; set; }
            public string keyName { get; set; }
            public string key { get; set; }
            public KeyEntry[] keys { get; set; }
        }
        sealed class Config { public Provider[] providers { get; set; } }
        sealed class Model { public decimal? actual_cost { get; set; } public decimal? cost { get; set; } }
        sealed class Usage { public Model[] model_stats { get; set; } }

        static readonly HttpClient client = new HttpClient { Timeout = TimeSpan.FromSeconds(12) };
        readonly string url, file;
        readonly string[] ids, names;
        readonly Action<long?> publish;
        readonly bool[] reading;
        readonly decimal?[] costs;
        readonly object sync = new object();
        long? lastTotal;
        DateTime stamp;
        HashSet<string>[] keys;

        internal UsageFeed(string url, string providersFile, string[] providerIds, string[] names, Action<long?> publish)
        {
            this.url = url; file = providersFile; ids = providerIds; this.names = names;
            this.publish = publish;
            reading = new bool[names.Length]; costs = new decimal?[names.Length];
        }

        // Keep only the configured accounts, and observe provider edits on the next tick.
        HashSet<string> AccountKeys(int index)
        {
            DateTime modified = File.GetLastWriteTimeUtc(file);
            if (keys == null || modified != stamp)
            {
                var config = new JavaScriptSerializer().Deserialize<Config>(File.ReadAllText(file));
                var selected = Array.ConvertAll(names, name => new HashSet<string>());
                foreach (var provider in config.providers)
                {
                    if (Array.IndexOf(ids, provider.id) < 0) continue;
                    for (int i = 0; i < names.Length; i++)
                    {
                        if (provider.keyName == names[i] && !string.IsNullOrEmpty(provider.key))
                            selected[i].Add(provider.key);
                        if (provider.keys == null) continue;
                        foreach (var entry in provider.keys)
                            if (entry.name == names[i] && !string.IsNullOrEmpty(entry.key)) selected[i].Add(entry.key);
                    }
                }
                keys = selected; stamp = modified;
            }
            return keys[index];
        }

        async Task<decimal> LifetimeCost(string key)
        {
            using (var request = new HttpRequestMessage(HttpMethod.Get, url))
            {
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
                request.Headers.UserAgent.ParseAdd("curl/8");
                using (var response = await client.SendAsync(request).ConfigureAwait(false))
                {
                    response.EnsureSuccessStatusCode();
                    var json = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
                    var usage = new JavaScriptSerializer().Deserialize<Usage>(json);
                    if (usage == null || usage.model_stats == null) throw new InvalidDataException();
                    decimal sum = 0;
                    foreach (var model in usage.model_stats)
                        sum += model.actual_cost.GetValueOrDefault() != 0 ? model.actual_cost.Value : model.cost.GetValueOrDefault();
                    return sum;
                }
            }
        }

        internal async Task Sample(int index)
        {
            if (string.IsNullOrWhiteSpace(url) || index < 0 || index >= names.Length) return;
            lock (sync)
            {
                if (reading[index]) return;
                reading[index] = true;
            }
            try
            {
                HashSet<string> selected;
                lock (sync) selected = AccountKeys(index);
                if (selected.Count == 0) return;
                var requests = new Task<decimal>[selected.Count];
                int n = 0;
                foreach (string key in selected) requests[n++] = LifetimeCost(key);
                decimal amount = 0;
                foreach (var cost in await Task.WhenAll(requests).ConfigureAwait(false)) amount += cost;
                lock (sync)
                {
                    costs[index] = amount;
                    decimal sum = 0;
                    foreach (var cost in costs)
                    {
                        if (!cost.HasValue) return;
                        sum += cost.Value;
                    }
                    long total = (long)Math.Round(sum, MidpointRounding.AwayFromZero);
                    if (total == lastTotal) return;
                    lastTotal = total;
                    publish(total);
                }
            }
            catch (Exception e) { Debug.WriteLine(e.Message); } // Keep the last complete reading.
            finally { lock (sync) reading[index] = false; }
        }
    }
}
