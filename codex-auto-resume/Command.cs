using System;
using System.Text;
using System.Globalization;
using System.Reflection;
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: AssemblyTitle("Codex 自动续接 · 命令行")]

internal static class Command {
    static int Main(string[] args) {
        Console.OutputEncoding = new UTF8Encoding(false);
        try {
            string cmd = args.Length == 0 ? "status" : args[0].ToLowerInvariant();
            if (cmd == "set" && args.Length == 2) ResumeConfig.Save(ResumeConfig.Parse(args[1]));
            else if (cmd == "reset" && args.Length == 1) ResumeConfig.Save(null);
            else if (cmd != "status" || args.Length > 1) {
                Console.WriteLine("codex-resume status       查看桌面版与 CLI 共用的用户阈值\ncodex-resume set 230000   设置自动续接阈值（tokens）\ncodex-resume reset        移除自定义阈值，交回 Codex 决定");
                return cmd == "help" || cmd == "--help" || cmd == "-h" ? 0 : 2;
            }
            long? active = ResumeConfig.Read();
            Console.WriteLine("Codex Desktop + CLI  |  " + (active.HasValue ? active.Value.ToString(CultureInfo.InvariantCulture) + " tokens" : "Codex 默认阈值"));
            Console.WriteLine(ResumeConfig.FileName);
            if (cmd != "status") Console.WriteLine("请重开桌面版或启动新的 CLI 进程。每个会话独立压缩，正在执行的任务在原会话内继续。");
            return 0;
        } catch (Exception ex) { Console.Error.WriteLine(ex.Message); return 1; }
    }
}
