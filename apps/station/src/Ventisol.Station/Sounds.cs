using System.IO;
using System.Media;
using Ventisol.Station.Core.Packing;

namespace Ventisol.Station;

// The short sounds of a Pakning station ("Lyd ved pakning", docs/plan-packing-checklist.md §6): one
// note for a piece accepted, three rising for an order complete, two low for a warning. Made here as
// WAV in memory rather than shipped as files, and played off the UI thread, so a scan never waits on
// the sound card. Only on a scan PC with the setting on; a PC without sound simply stays silent.
static class Sounds
{
    const int Rate = 22050;

    static readonly Lazy<byte[]> OkSound = new(() => Wave([(1046, 110)]));
    static readonly Lazy<byte[]> DoneSound = new(() => Wave([(784, 120), (988, 120), (1318, 260)]));
    static readonly Lazy<byte[]> WarnSound = new(() => Wave([(330, 170), (0, 70), (330, 170)]));

    public static void Play(PackingCue cue)
    {
        var sound = cue switch
        {
            PackingCue.Ok => OkSound,
            PackingCue.Done => DoneSound,
            PackingCue.Warn => WarnSound,
            _ => null,
        };
        if (sound is null) return;
        _ = Task.Run(() =>
        {
            try
            {
                using var stream = new MemoryStream(sound.Value);
                using var player = new SoundPlayer(stream);
                player.PlaySync();
            }
            catch (Exception ex) { Log.Write($"Sound not played: {ex.Message}"); }
        });
    }

    // 16-bit mono PCM: each note its frequency (0 is silence) for its milliseconds, with a short fade in
    // and out so it does not click.
    static byte[] Wave((int Hz, int Ms)[] notes)
    {
        var samples = new List<short>();
        foreach (var (hz, ms) in notes)
        {
            var n = Rate * ms / 1000;
            var fade = Math.Min(n / 4, Rate / 200);
            for (var i = 0; i < n; i++)
            {
                var envelope = Math.Min(1.0, Math.Min(i, n - 1 - i) / (double)Math.Max(1, fade));
                samples.Add(hz == 0 ? (short)0 : (short)(Math.Sin(2 * Math.PI * hz * i / Rate) * 12000 * envelope));
            }
        }
        using var stream = new MemoryStream();
        using (var w = new BinaryWriter(stream))
        {
            var data = samples.Count * 2;
            w.Write("RIFF"u8);
            w.Write(36 + data);
            w.Write("WAVE"u8);
            w.Write("fmt "u8);
            w.Write(16);
            w.Write((short)1);
            w.Write((short)1);
            w.Write(Rate);
            w.Write(Rate * 2);
            w.Write((short)2);
            w.Write((short)16);
            w.Write("data"u8);
            w.Write(data);
            foreach (var s in samples) w.Write(s);
        }
        return stream.ToArray();
    }
}
