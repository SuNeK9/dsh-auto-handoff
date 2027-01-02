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
        public sealed class Account { public string name { get; set; } }
        public Account[] accounts { get; set; }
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
        public string BusyUrl { get; set; }
        internal static readonly string Folder = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "QualityIsland");

        internal static Sources Load()
        {
            var path = Path.Combine(Folder, "sources.json");
            var json = new JavaScriptSerializer();
            var sources = File.Exists(path) ? json.Deserialize<Sources>(File.ReadAllText(path)) : new Sources();
            if (!string.IsNullOrWhiteSpace(sources.QualityPage) && !Keyboard.Modifiers.HasFlag(ModifierKeys.Shift))
                return sources;

            var panel = new StackPanel { Margin = new Thickness(24) };
            var dialog = new Window {
                Title = "质量灵动岛 · 数据来源", Width = 480, SizeToContent = SizeToContent.Height,
                ResizeMode = ResizeMode.NoResize, WindowStartupLocation = WindowStartupLocation.CenterScreen,
                Content = panel, FontFamily = new FontFamily("Microsoft YaHei UI"), FontSize = 14
            };
            panel.Children.Add(new TextBlock { Text = "质量页网址", FontWeight = FontWeights.SemiBold });
            var page = Field(sources.QualityPage);
            panel.Children.Add(page);
            panel.Children.Add(new TextBlock { Text = "并发接口网址（选填）", FontWeight = FontWeights.SemiBold });
            var busy = Field(sources.BusyUrl);
            panel.Children.Add(busy);
            panel.Children.Add(new TextBlock { Text = "单号请先在 Ego 登录。双号按说明配置 accounts.json。按住 Shift 启动可更改地址。",
                Foreground = Brushes.DimGray, FontSize = 13, TextWrapping = TextWrapping.Wrap });
            var start = new Button { Content = "保存并启动", IsDefault = true, HorizontalAlignment = HorizontalAlignment.Right,
                Padding = new Thickness(18, 6, 18, 6), Margin = new Thickness(0, 20, 0, 0) };
            start.Click += (s, e) => {
                if (string.IsNullOrWhiteSpace(page.Text)) { page.Focus(); return; }
                sources.QualityPage = page.Text.Trim();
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
