namespace MaiPushWinUI;

/// <summary>
/// ウィンドウの復帰・前面化・フォーカス取得に必要な操作の抽象。
/// WinUI 3 の AppWindow / Window と Win32 API の組み合わせを単体テスト可能にするために分離している。
/// </summary>
internal interface IWindowForegroundOps
{
    bool IsMinimized { get; }
    bool IsAlwaysOnTop { get; }
    bool IsForeground { get; }
    uint ForegroundThreadId { get; }
    uint CurrentThreadId { get; }

    void Restore();
    void Show();
    void MoveInZOrderAtTop();
    void Activate();
    bool TrySetForeground();
    void BringWindowToTop();
    bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach);
    void SetAlwaysOnTop(bool value);
}

/// <summary>
/// システムトレイや通知からの復帰時に、ウィンドウを表示・最小化復元・最前面化・フォーカス取得まで
/// 確実に行うためのヘルパー（Issue #372）。
///
/// Windows では別プロセスがフォアグラウンド権限を持つ状態（トレイ格納中など）からの
/// Show / SetForegroundWindow / Window.Activate だけでは背面に表示されることがある。
/// そのため以下の順で段階的にフォアグラウンド化を試みる:
/// 1. 最小化解除（Restore）＋表示（Show）＋通常の前面化（MoveInZOrderAtTop / BringWindowToTop / SetForegroundWindow / Activate）
/// 2. まだフォアグラウンドになっていなければ、現在のフォアグラウンドスレッドへ一時的に
///    AttachThreadInput して前面化を再試行（finally で必ず切り離す）
/// 3. UIPI 等で AttachThreadInput も通らない場合は、元の AlwaysOnTop 状態が false のときだけ
///    一時的に AlwaysOnTop を true にして前面化・フォーカス取得を試み、finally で必ず false に戻す
///    （常時最前面には残さない）
/// </summary>
internal static class WindowForegroundHelper
{
    public static bool BringToFront(IWindowForegroundOps ops)
    {
        ArgumentNullException.ThrowIfNull(ops);

        // 1. 最小化解除と表示。非表示＋最小化の組み合わせでは Show 後に再復元が必要なケースもあるため両方で確認する
        if (ops.IsMinimized)
            ops.Restore();
        ops.Show();
        if (ops.IsMinimized)
            ops.Restore();

        // 2. 標準手段での前面化・アクティブ化
        ops.MoveInZOrderAtTop();
        ops.BringWindowToTop();
        ops.TrySetForeground();
        ops.Activate();

        if (ops.IsForeground)
            return true;

        // 3. フォアグラウンドロック回避: 現在のフォアグラウンドウィンドウのスレッドへ一時的に入力キューを結合する
        uint fgThread = ops.ForegroundThreadId;
        uint curThread = ops.CurrentThreadId;
        if (fgThread != 0 && curThread != 0 && fgThread != curThread)
        {
            bool attached = ops.AttachThreadInput(curThread, fgThread, true);
            if (attached)
            {
                try
                {
                    ops.BringWindowToTop();
                    ops.TrySetForeground();
                    ops.Activate();
                }
                finally
                {
                    ops.AttachThreadInput(curThread, fgThread, false);
                }
            }
        }

        if (ops.IsForeground)
            return true;

        // 4. 最終フォールバック: 一時的に AlwaysOnTop を切り替えて Z オーダーを最前面へ持ち上げ、必ず元に戻す
        bool wasAlwaysOnTop = ops.IsAlwaysOnTop;
        if (!wasAlwaysOnTop)
        {
            ops.SetAlwaysOnTop(true);
            try
            {
                ops.BringWindowToTop();
                ops.TrySetForeground();
                ops.Activate();
            }
            finally
            {
                ops.SetAlwaysOnTop(false);
            }
        }
        else
        {
            ops.BringWindowToTop();
            ops.TrySetForeground();
            ops.Activate();
        }

        return ops.IsForeground;
    }
}
