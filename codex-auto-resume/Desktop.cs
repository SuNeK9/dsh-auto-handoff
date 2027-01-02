using System;
using System.Globalization;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media;
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyTitle("Codex 自动续接")]

internal static class Desktop {
    static Window window;
    static TextBox limit;
    static TextBlock current, notice;
    static T Find<T>(string name) where T:class { return (T)window.FindName(name); }
    static void ShowValue(bool changed) {
        long? saved = ResumeConfig.Read();
        limit.Text = (saved ?? ResumeConfig.Suggested).ToString(CultureInfo.InvariantCulture);
        current.Text = saved.HasValue ? "当前：" + saved.Value.ToString("N0", CultureInfo.InvariantCulture) : "当前：Codex 默认";
        notice.Foreground = new SolidColorBrush(Color.FromRgb(49, 100, 78));
        notice.Text = changed ? "已保存。请重开 Codex 桌面版或启动新的 CLI 进程，设置窗口可以关闭。" : "选择低于模型上下文窗口的数值。两端共用此设置，保存后无需常驻。";
    }
    static void Save(bool reset) {
        try {
            long? next = reset ? (long?)null : ResumeConfig.Parse(limit.Text);
            ResumeConfig.Save(next);
            ShowValue(true);
        } catch (Exception ex) {
            notice.Foreground = Brushes.Firebrick;
            notice.Text = ex.Message;
            limit.Focus(); limit.SelectAll();
        }
    }
    [STAThread] static int Main() {
        try {
            var app = new Application();
            using (var xaml = Assembly.GetExecutingAssembly().GetManifestResourceStream("Window.xaml")) window = (Window)XamlReader.Load(xaml);
            limit = Find<TextBox>("Limit"); current = Find<TextBlock>("Current"); notice = Find<TextBlock>("Notice");
            current.ToolTip = ResumeConfig.FileName;
            foreach (string id in new [] { "Small", "Medium", "Large" }) {
                Find<Button>(id).Click += (sender, evt) => { limit.Text = (string)((Button)sender).Tag; limit.Focus(); limit.SelectAll(); };
            }
            Find<Button>("Apply").Click += (sender, evt) => Save(false);
            Find<Button>("Reset").Click += (sender, evt) => Save(true);
            ShowValue(false);
            return app.Run(window);
        } catch (Exception ex) { MessageBox.Show(ex.GetBaseException().Message, "Codex 自动续接", MessageBoxButton.OK, MessageBoxImage.Error); return 1; }
    }
}
