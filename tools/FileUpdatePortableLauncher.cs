using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

namespace FileUpdatePortable
{
    /// <summary>
    /// 解压目录版便携启动器：
    /// - 应用已运行时，只把本次参数写入队列，立即退出；
    /// - 未运行时，直接启动同目录 FileUpdate.exe，不再重复解压。
    /// </summary>
    static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            string dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
            string app = Path.Combine(dir, "FileUpdate.exe");
            string launcher = Path.Combine(dir, "FileUpdatePortable.exe");
            string data = Path.Combine(dir, "FileUpdate-Data");
            string lockFile = Path.Combine(data, "portable-instance.lock");
            string queueDir = Path.Combine(data, "portable-invocations");

            if (!File.Exists(app))
            {
                return 1;
            }

            // 已有便携实例：只投递参数，不再启动 Electron。
            int pid;
            if (TryReadRunningPid(lockFile, out pid) && IsRunning(pid))
            {
                if (args.Length > 0 && TryQueue(queueDir, args))
                {
                    return 0;
                }
            }

            var info = new ProcessStartInfo();
            info.FileName = app;
            info.WorkingDirectory = dir;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.Arguments = JoinArguments(args);
            info.EnvironmentVariables["PORTABLE_EXECUTABLE_DIR"] = dir;
            info.EnvironmentVariables["PORTABLE_EXECUTABLE_FILE"] = launcher;
            try
            {
                Process.Start(info);
                return 0;
            }
            catch
            {
                return 2;
            }
        }

        static bool TryReadRunningPid(string lockFile, out int pid)
        {
            pid = 0;
            try
            {
                if (!File.Exists(lockFile)) return false;
                return int.TryParse(File.ReadAllText(lockFile, Encoding.UTF8).Trim(), out pid) && pid > 0;
            }
            catch { return false; }
        }

        static bool IsRunning(int pid)
        {
            try
            {
                using (var process = Process.GetProcessById(pid))
                {
                    return !process.HasExited;
                }
            }
            catch { return false; }
        }

        static bool TryQueue(string queueDir, string[] args)
        {
            try
            {
                Directory.CreateDirectory(queueDir);
                string id = DateTime.Now.ToString("yyyyMMddHHmmssfff") + "-" +
                            Process.GetCurrentProcess().Id + "-" +
                            Guid.NewGuid().ToString("N").Substring(0, 8);
                string body = "{\"argv\":" + JsonArray(args) + "}";
                string temp = Path.Combine(queueDir, id + ".tmp");
                string final = Path.Combine(queueDir, id + ".json");
                File.WriteAllText(temp, body, new UTF8Encoding(false));
                File.Move(temp, final);
                return true;
            }
            catch { return false; }
        }

        static string JsonArray(string[] values)
        {
            var sb = new StringBuilder("[");
            for (int i = 0; i < values.Length; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append('"').Append(Escape(values[i])).Append('"');
            }
            return sb.Append(']').ToString();
        }

        static string Escape(string value)
        {
            return (value ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        static string JoinArguments(string[] args)
        {
            var sb = new StringBuilder();
            foreach (string value in args)
            {
                if (sb.Length > 0) sb.Append(' ');
                sb.Append('"').Append((value ?? "").Replace("\"", "\\\"")).Append('"');
            }
            return sb.ToString();
        }
    }
}
