using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace MaiPushWinUI;

/// <summary>
/// WebView2 側の JS SSE ブリッジを置き換える C# 単一の SSE + フォールバックポーリング通知受信機。
/// 複数タブを開いても SSE 接続・ポーリングが重複せず、トレイ格納中に WebView2 をサスペンドしても
/// バックグラウンドでリアルタイム通知を受け取れる。
/// </summary>
internal sealed class SseNotificationService : IDisposable
{
    private const string BaseUrl = "https://koinoyamai.love";
    private static readonly Uri BaseUri = new(BaseUrl);
    private static readonly TimeSpan SseReadTimeout = TimeSpan.FromSeconds(90);

    private static readonly HttpClient SseHttp = new() { Timeout = Timeout.InfiniteTimeSpan };
    private static readonly HttpClient ApiHttp = new() { Timeout = TimeSpan.FromSeconds(15) };

    private readonly Action<string, string, string, string> _onNotification;
    private readonly CancellationTokenSource _cts = new();
    private readonly SemaphoreSlim _pollLock = new(1, 1);
    private readonly Diagnostics.ThrottledFault _faultLog = new(30_000);

    private int _lastNotifId;
    private bool _initialized;

    public SseNotificationService(Action<string, string, string, string> onNotification)
    {
        _onNotification = onNotification;
    }

    public void Start()
    {
        _ = RunAsync(_cts.Token);
    }

    private async Task RunAsync(CancellationToken ct)
    {
        try
        {
            await InitLastIdAsync(ct).ConfigureAwait(false);
            await Task.WhenAll(
                RunSseLoopAsync(ct),
                RunFallbackPollLoopAsync(ct)).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
        }
        catch (Exception ex)
        {
            _faultLog.Report("SseNotificationService.Run", ex);
        }
    }

    private async Task InitLastIdAsync(CancellationToken ct)
    {
        try
        {
            using var resp = await ApiHttp.GetAsync($"{BaseUrl}/api/history?limit=1", ct).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode) return;

            await using var stream = await resp.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
            using var doc = await JsonDocument.ParseAsync(stream, cancellationToken: ct).ConfigureAwait(false);

            if (doc.RootElement.TryGetProperty("logs", out var logs) &&
                logs.ValueKind == JsonValueKind.Array &&
                logs.GetArrayLength() > 0 &&
                logs[0].TryGetProperty("id", out var idProp) &&
                idProp.TryGetInt32(out var id) &&
                id > 0)
            {
                _lastNotifId = id;
                _initialized = true;
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch
        {
            // オフライン起動時などはループ側で初期化する
        }
    }

    private async Task RunSseLoopAsync(CancellationToken ct)
    {
        int retryMs = 5000;

        while (!ct.IsCancellationRequested)
        {
            // 接続確立（2xx 応答）できた時刻。確立前に失敗した場合は null のまま
            DateTime? connectedAt = null;
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, $"{BaseUrl}/api/events/stream");
                req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));

                using var resp = await SseHttp.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct)
                    .ConfigureAwait(false);
                resp.EnsureSuccessStatusCode();

                connectedAt = DateTime.UtcNow;

                await using var stream = await resp.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
                using var reader = new StreamReader(stream, Encoding.UTF8);

                var dataBuf = new StringBuilder();
                while (!ct.IsCancellationRequested)
                {
                    using var readCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                    readCts.CancelAfter(SseReadTimeout);
                    string? line;
                    try
                    {
                        line = await reader.ReadLineAsync(readCts.Token).ConfigureAwait(false);
                    }
                    catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                    {
                        // サーバーの 25 秒 ping が 90 秒以上届かなければハーフオープンとみなし再接続
                        break;
                    }
                    if (line is null) break;

                    if (line.Length == 0)
                    {
                        if (dataBuf.Length > 0)
                        {
                            var payload = dataBuf.ToString();
                            dataBuf.Clear();
                            if (IsHistoryUpdatedEvent(payload))
                                await PollAndNotifyAsync(ct).ConfigureAwait(false);
                        }
                        continue;
                    }

                    if (line[0] == ':') continue; // ": ping" 等のコメント行

                    if (line.StartsWith("data:", StringComparison.Ordinal))
                    {
                        var val = line.Length > 5 && line[5] == ' ' ? line[6..] : line[5..];
                        if (dataBuf.Length > 0) dataBuf.Append('\n');
                        dataBuf.Append(val);
                    }
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _faultLog.Report("SseNotificationService.Stream", ex.Message);
            }

            // 30 秒以上安定して接続できていた場合だけバックオフを初期値に戻す
            if (connectedAt is { } since && DateTime.UtcNow - since >= TimeSpan.FromSeconds(30)) retryMs = 5000;
            var delayMs = retryMs;
            retryMs = Math.Min(retryMs * 2, 60_000);
            var jitter = Random.Shared.Next(0, Math.Max(1000, delayMs / 5));
            try { await Task.Delay(delayMs + jitter, ct).ConfigureAwait(false); }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            continue;
        }
    }

    private async Task RunFallbackPollLoopAsync(CancellationToken ct)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(30));
        while (await timer.WaitForNextTickAsync(ct).ConfigureAwait(false))
        {
            await PollAndNotifyAsync(ct).ConfigureAwait(false);
        }
    }

    private async Task PollAndNotifyAsync(CancellationToken ct)
    {
        await _pollLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var resp = await ApiHttp.GetAsync($"{BaseUrl}/api/history?limit=10", ct).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode) return;

            await using var stream = await resp.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
            using var doc = await JsonDocument.ParseAsync(stream, cancellationToken: ct).ConfigureAwait(false);

            if (!doc.RootElement.TryGetProperty("logs", out var logs) ||
                logs.ValueKind != JsonValueKind.Array)
                return;

            if (!_initialized)
            {
                int maxId = 0;
                foreach (var item in logs.EnumerateArray())
                {
                    if (item.ValueKind == JsonValueKind.Object &&
                        item.TryGetProperty("id", out var idEl) &&
                        idEl.TryGetInt32(out var id) &&
                        id > maxId)
                    {
                        maxId = id;
                    }
                }
                if (maxId > 0) _lastNotifId = maxId;
                _initialized = true;
                return;
            }

            var pending = new List<(int Id, string Title, string Body, string Image, string Url)>();
            foreach (var item in logs.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object) continue;
                if (!item.TryGetProperty("id", out var idEl) || !idEl.TryGetInt32(out var id)) continue;
                if (id <= _lastNotifId) continue;

                var title = GetString(item, "title");
                var body = GetString(item, "body");
                var image = ResolveAbsoluteUrl(GetString(item, "image"));
                var url = ResolveAbsoluteUrl(GetString(item, "url"));
                pending.Add((id, title, body, image, url));
            }

            if (pending.Count == 0) return;
            pending.Sort((a, b) => a.Id.CompareTo(b.Id));

            foreach (var n in pending)
            {
                _lastNotifId = n.Id;
                _onNotification(n.Title, n.Body, n.Image, n.Url);
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            _faultLog.Report("SseNotificationService.Poll", ex.Message);
        }
        finally
        {
            _pollLock.Release();
        }
    }

    private static bool IsHistoryUpdatedEvent(string payload)
    {
        try
        {
            using var doc = JsonDocument.Parse(payload);
            return doc.RootElement.TryGetProperty("type", out var t) &&
                   t.ValueKind == JsonValueKind.String &&
                   t.GetString() == "history-updated";
        }
        catch
        {
            return false;
        }
    }

    private static string GetString(JsonElement obj, string prop)
    {
        return obj.TryGetProperty(prop, out var el) && el.ValueKind == JsonValueKind.String
            ? el.GetString() ?? ""
            : "";
    }

    private static string ResolveAbsoluteUrl(string raw)
    {
        if (string.IsNullOrEmpty(raw)) return "";
        return Uri.TryCreate(BaseUri, raw, out var resolved) ? resolved.AbsoluteUri : "";
    }

    public void Dispose()
    {
        try { _cts.Cancel(); } catch { }
        try { _cts.Dispose(); } catch { }
        try { _pollLock.Dispose(); } catch { }
    }
}
