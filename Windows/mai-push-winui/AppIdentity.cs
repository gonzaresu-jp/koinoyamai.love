namespace MaiPushWinUI;

/// <summary>
/// 実行形態の判定。
/// - パッケージ版（Microsoft Store / MSIX）: Package.Current が取得できる。
///   自動起動は StartupTask、レジストリ書込み（Run キー・WER LocalDumps）は仮想化されて効かない。
/// - 非パッケージ版（従来の Inno Setup EXE）: Package.Current は例外になる。
/// </summary>
internal static class AppIdentity
{
    public static bool IsPackaged { get; } = DetectPackaged();

    private static bool DetectPackaged()
    {
        try
        {
            _ = Windows.ApplicationModel.Package.Current;
            return true;
        }
        catch
        {
            // APPMODEL_ERROR_NO_PACKAGE（パッケージ ID なし）
            return false;
        }
    }
}
