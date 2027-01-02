using System;
using System.IO;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;

namespace QualityIsland
{
    internal sealed class AccountSettings
    {
        public sealed class Account { public string name { get; set; } public string authFile { get; set; } }
        public string qualityPath { get; set; }
        public string statusPath { get; set; }
        public string model { get; set; }
        public Account[] accounts { get; set; }
        static string Endpoint(string baseUrl, string path)
        {
            if (string.IsNullOrWhiteSpace(path)) return baseUrl;
            var origin = new Uri(baseUrl);
            return new Uri(new Uri(origin, "/"), path).AbsoluteUri;
        }
        internal string QualityUrl(Sources sources) { return Endpoint(sources.QualityPage, qualityPath); }
        internal string StatusUrl(Sources sources)
        {
            return string.IsNullOrWhiteSpace(statusPath) ? null : Endpoint(sources.QualityPage, statusPath);
        }
        static string ResolveFile(string file)
        {
            return string.IsNullOrWhiteSpace(file) ? null : Path.Combine(AppDomain.CurrentDomain.BaseDirectory, file);
        }
        internal string[] AuthFiles(Sources sources)
        {
            return accounts == null || accounts.Length == 0 ? new[] { ResolveFile(sources.AuthFile) }
                : Array.ConvertAll(accounts, a => ResolveFile(a.authFile));
        }
        public string[] providerIds { get; set; }
        public string usageUrl { get; set; }
        public string providersFile { get; set; }
        internal static AccountSettings Load()
        {
            string file = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "accounts.json");
            return File.Exists(file) ? new JavaScriptSerializer().Deserialize<AccountSettings>(File.ReadAllText(file))
                : new AccountSettings();
        }
    }

    internal sealed class Sources
    {
        public string QualityPage { get; set; }
        public string AuthFile { get; set; }
        public string BusyUrl { get; set; }
        internal static readonly string Folder = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "QualityIsland");

        internal static Sources Load()
        {
            var path = Path.Combine(Folder, "sources.json");
            var json = new JavaScriptSerializer();
            var sources = File.Exists(path) ? json.Deserialize<Sources>(File.ReadAllText(path)) : new Sources();
            var options = AccountSettings.Load();
            bool configured = options.accounts != null && options.accounts.Length != 0;
            bool hasPath = !string.IsNullOrWhiteSpace(options.qualityPath);
            if (!string.IsNullOrWhiteSpace(sources.QualityPage) && (configured || sources.AuthFile != null)
                && !Keyboard.Modifiers.HasFlag(ModifierKeys.Shift)) return sources;

            var panel = new StackPanel { Margin = new Thickness(24) };
            var dialog = new Window {
                Title = "质量灵动岛 · 数据来源", Width = 480, SizeToContent = SizeToContent.Height,
                ResizeMode = ResizeMode.NoResize, WindowStartupLocation = WindowStartupLocation.CenterScreen,
                Content = panel, FontFamily = new FontFamily("Microsoft YaHei UI"), FontSize = 14
            };
            panel.Children.Add(new TextBlock { Text = hasPath ? "质量站点网址" : "质量 API 完整网址", FontWeight = FontWeights.SemiBold });
            var page = Field(sources.QualityPage);
            panel.Children.Add(page);
            var auth = Field(sources.AuthFile);
            if (!configured)
            {
                panel.Children.Add(new TextBlock { Text = "单号授权 JSON 文件路径（公开接口留空）", FontWeight = FontWeights.SemiBold });
                panel.Children.Add(auth);
            }
            panel.Children.Add(new TextBlock { Text = "并发接口网址（选填）", FontWeight = FontWeights.SemiBold });
            var busy = Field(sources.BusyUrl);
            panel.Children.Add(busy);
            string help = configured ? "已从 accounts.json 读取账号设置。" : "双号或模型状态请配置 accounts.json。";
            panel.Children.Add(new TextBlock { Text = help + "按住 Shift 启动可更改地址。",
                Foreground = Brushes.DimGray, FontSize = 13, TextWrapping = TextWrapping.Wrap });
            var start = new Button { Content = "保存并启动", IsDefault = true, HorizontalAlignment = HorizontalAlignment.Right,
                Padding = new Thickness(18, 6, 18, 6), Margin = new Thickness(0, 20, 0, 0) };
            start.Click += (s, e) => {
                Uri endpoint;
                if (!Uri.TryCreate(page.Text.Trim(), UriKind.Absolute, out endpoint)) { page.Focus(); return; }
                sources.QualityPage = page.Text.Trim();
                if (!configured) sources.AuthFile = auth.Text.Trim().Trim('"');
                sources.BusyUrl = busy.Text.Trim();
                Directory.CreateDirectory(Folder);
                File.WriteAllText(path, json.Serialize(sources));
                dialog.DialogResult = true;
            };
            panel.Children.Add(start);
            dialog.Loaded += (s, e) => page.Focus();
            return dialog.ShowDialog() == true ? sources : null;
        }

        static TextBox Field(string text)
        {
            return new TextBox { Text = text ?? "", Padding = new Thickness(7, 5, 7, 5),
                Margin = new Thickness(0, 6, 0, 16) };
        }
    }
}
