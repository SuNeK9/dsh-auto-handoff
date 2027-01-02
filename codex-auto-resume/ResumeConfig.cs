using System;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

// Codex Desktop 与 CLI 共用的用户级设置。压缩、检查点与续跑均由各自的原生线程处理。
internal static class ResumeConfig
{
    public const long Suggested = 230000;
    const string Key = "model_auto_compact_token_limit";
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly Regex Field = new Regex("^[ \\t]*(?:" + Key + "|\"" + Key + "\"|'" + Key + "')[ \\t]*=[ \\t]*(?<n>[^# \\t\\r\\n]+)");
    public static string FileName {
        get {
            string home = Environment.GetEnvironmentVariable("CODEX_HOME");
            if (String.IsNullOrWhiteSpace(home)) home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex");
            return Path.GetFullPath(Path.Combine(home, "config.toml"));
        }
    }
    public static long Parse(string input) {
        long value;
        if (!long.TryParse(input.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out value) || value < 1)
            throw new ArgumentException("请输入大于 0 的整数作为上下文阈值。");
        return value;
    }

    // 仅定位首个表头之前的顶层整数。跳过多行提示词、数组、引号和行内注释，
    // 不重排 TOML，也不替换 profile、provider 或项目中的同名键。
    static int Locate(string text, out int lineEnd, out Group number) {
        char quote = '\0'; int depth = 0;
        for (int start = 0; start < text.Length; start = lineEnd) {
            int nl = text.IndexOf('\n', start);
            lineEnd = nl < 0 ? text.Length : nl + 1;
            string s = text.Substring(start, lineEnd-start);
            if (quote == '\0' && depth == 0) {
                if (s.TrimStart().StartsWith("[", StringComparison.Ordinal)) break;
                Match match = Field.Match(s);
                if (match.Success) { number = match.Groups["n"]; return start; }
            }
            for (int i = 0; i < s.Length; i++) {
                char c = s[i];
                if (quote != '\0') {
                    if (quote == '"' && c == '\\') { i++; continue; }
                    if (c == quote && i+2 < s.Length && s[i+1] == c && s[i+2] == c) {
                        i += 2; while (i+1 < s.Length && s[i+1] == c) i++; quote = '\0';
                    }
                } else if (c == '#') break;
                else if (c == '[' || c == '{') depth++;
                else if (c == ']' || c == '}') depth--;
                else if (c == '"' || c == '\'') {
                    if (i+2 < s.Length && s[i+1] == c && s[i+2] == c) { quote = c; i += 2; }
                    else while (++i < s.Length && s[i] != c) if (c == '"' && s[i] == '\\') i++;
                }
            }
        }
        number = null; lineEnd = 0; return -1;
    }
    static long ReadNumber(string raw) {
        string s = raw.Replace("_", "");
        if (s.StartsWith("0x")) return Convert.ToInt64(s.Substring(2), 16);
        if (s.StartsWith("0o")) return Convert.ToInt64(s.Substring(2), 8);
        if (s.StartsWith("0b")) return Convert.ToInt64(s.Substring(2), 2);
        return Int64.Parse(s, CultureInfo.InvariantCulture);
    }
    public static long? Read() {
        string file = FileName;
        if (!File.Exists(file)) return null;
        int end; Group n;
        Locate(File.ReadAllText(file, Utf8), out end, out n);
        return n == null ? (long?)null : ReadNumber(n.Value);
    }
    public static void Save(long? value) {
        string file = FileName;
        string lockName;
        using (var sha = SHA256.Create()) lockName = "Local\\CodexResume-" + BitConverter.ToString(sha.ComputeHash(Utf8.GetBytes(file.ToUpperInvariant())));
        using (var mutex = new Mutex(false, lockName)) {
            try { mutex.WaitOne(); } catch (AbandonedMutexException) { }
            try {
                bool exists = File.Exists(file);
                byte[] bytes = exists ? File.ReadAllBytes(file) : new byte[0];
                int bom = bytes.Length >= 3 && bytes[0]==239 && bytes[1]==187 && bytes[2]==191 ? 3 : 0;
                string text = Utf8.GetString(bytes, bom, bytes.Length-bom);
                int end; Group n;
                int start = Locate(text, out end, out n);
                string next;
                if (value.HasValue) {
                    string digits = value.Value.ToString(CultureInfo.InvariantCulture);
                    string sep = text.Contains("\r\n") ? "\r\n" : "\n";
                    next = n == null ? Key + " = " + digits + sep + text : text.Remove(start+n.Index, n.Length).Insert(start+n.Index, digits);
                } else {
                    if (n == null) return;
                    next = text.Remove(start, end-start);
                }
                if (text == next) return;
                Directory.CreateDirectory(Path.GetDirectoryName(file));
                string tmp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
                try {
                    File.WriteAllText(tmp, next, new UTF8Encoding(bom != 0));
                    if (exists) File.Replace(tmp, file, null); else File.Move(tmp, file);
                } finally { File.Delete(tmp); }
            } finally { mutex.ReleaseMutex(); }
        }
    }
}
