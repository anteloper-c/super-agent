// Windows .NET Framework console launcher. No cmd.exe, shell expansion or profile.
using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Text;

internal static class WorkerShim
{
    // Preserve empty arguments, embedded quotes and trailing backslashes for Windows argv.
    private static string Quote(string value)
    {
        var text = new StringBuilder("\"");
        int slashes = 0;
        foreach (char ch in value)
        {
            if (ch == '\\') { slashes++; continue; }
            text.Append('\\', ch == '"' ? 2 * slashes + 1 : slashes);
            text.Append(ch);
            slashes = 0;
        }
        return text.Append('\\', 2 * slashes).Append('"').ToString();
    }

    private static int Main(string[] args)
    {
        try
        {
            string file = Assembly.GetExecutingAssembly().Location;
            string dir = Path.GetDirectoryName(file);
            string name = Path.GetFileNameWithoutExtension(file).ToLowerInvariant();
            if (name != "gh" && name != "lark-cli")
            {
                Console.Error.WriteLine(name + " is blocked in this installation.");
                return 1;
            }
            string[] lines = File.ReadAllLines(Path.Combine(dir, "worker-targets.txt"), Encoding.UTF8);
            if (lines.Length != 3 || !lines[0].StartsWith("# Written by dsh-superagent ", StringComparison.Ordinal)) return 1;
            string program = lines[name == "gh" ? 1 : 2];
            if (program.Length < 4 || program[1] != ':' || program[2] != '\\' ||
                !program.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ||
                String.Equals(Path.GetDirectoryName(Path.GetFullPath(program)), dir, StringComparison.OrdinalIgnoreCase))
            {
                Console.Error.WriteLine(name + " is unavailable in this installation.");
                return 1;
            }
            var start = new ProcessStartInfo(program, String.Join(" ", Array.ConvertAll(args, Quote)));
            start.UseShellExecute = false;
            string path = Environment.GetEnvironmentVariable("PATH") ?? "";
            var entries = Array.FindAll(path.Split(';'), p => p.Length > 0 &&
                !String.Equals(p.Trim().Trim('"').TrimEnd('\\', '/'), dir, StringComparison.OrdinalIgnoreCase));
            start.EnvironmentVariables["PATH"] = String.Join(";", entries);
            using (Process child = Process.Start(start))
            {
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception)
        {
            Console.Error.WriteLine("Cannot launch the configured Worker CLI.");
            return 1;
        }
    }
}
