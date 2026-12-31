using MaiPushWinUI;

namespace MaiPushWinUI.Tests;

internal static class Program
{
    private static int _passed;
    private static int _failed;

    private static int Main()
    {
        Run("HiddenWindow_DirectForeground_SucceedsWithoutFallbacks", TestHiddenWindowDirectForeground);
        Run("MinimizedWindow_IsRestoredAndShown", TestMinimizedWindowRestored);
        Run("HiddenAndMinimized_RestoresAgainAfterShowIfStillMinimized", TestHiddenAndMinimizedRestoresAfterShow);
        Run("ForegroundLock_AttachThreadInput_SucceedsAndAlwaysDetaches", TestAttachThreadInputFallback);
        Run("ForegroundLock_AttachFails_PulsesAlwaysOnTopAndResetsFalse", TestAlwaysOnTopPulseFallback);
        Run("ExceptionInActivate_DuringAttach_StillDetachesThreadInput", TestExceptionDuringAttachStillDetaches);
        Run("ExceptionInActivate_DuringAlwaysOnTopPulse_StillResetsAlwaysOnTop", TestExceptionDuringAlwaysOnTopPulseStillResets);
        Run("AlreadyAlwaysOnTop_IsNotClearedByFallback", TestAlreadyAlwaysOnTopPreserved);
        Run("NullOps_ThrowsArgumentNullException", TestNullOpsThrows);

        Console.WriteLine($"Result: {_passed} passed, {_failed} failed");
        return _failed == 0 ? 0 : 1;
    }

    private static void Run(string name, Action test)
    {
        try
        {
            test();
            _passed++;
            Console.WriteLine($"[PASS] {name}");
        }
        catch (Exception ex)
        {
            _failed++;
            Console.Error.WriteLine($"[FAIL] {name}: {ex.Message}");
        }
    }

    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static void TestHiddenWindowDirectForeground()
    {
        var fake = new FakeWindowForegroundOps
        {
            IsMinimized = false,
            DirectForegroundSucceeds = true,
        };

        bool result = WindowForegroundHelper.BringToFront(fake);

        Assert(result, "Expected BringToFront to return true");
        Assert(fake.IsForeground, "Expected window to be foreground");
        Assert(fake.Calls.Contains("Show"), "Expected Show to be called");
        Assert(fake.Calls.Contains("MoveInZOrderAtTop"), "Expected MoveInZOrderAtTop to be called");
        Assert(fake.Calls.Contains("BringWindowToTop"), "Expected BringWindowToTop to be called");
        Assert(fake.Calls.Contains("TrySetForeground"), "Expected TrySetForeground to be called");
        Assert(fake.Calls.Contains("Activate"), "Expected Activate to be called");
        Assert(!fake.Calls.Any(c => c.StartsWith("AttachThreadInput", StringComparison.Ordinal)),
            "AttachThreadInput should not be called when direct foreground succeeds");
        Assert(!fake.Calls.Any(c => c.StartsWith("SetAlwaysOnTop", StringComparison.Ordinal)),
            "SetAlwaysOnTop should not be called when direct foreground succeeds");
        Assert(!fake.IsAlwaysOnTop, "IsAlwaysOnTop must remain false");
    }

    private static void TestMinimizedWindowRestored()
    {
        var fake = new FakeWindowForegroundOps
        {
            IsMinimized = true,
            DirectForegroundSucceeds = true,
        };

        bool result = WindowForegroundHelper.BringToFront(fake);

        Assert(result, "Expected BringToFront to return true");
        Assert(!fake.IsMinimized, "Expected window to be unminimized");
        int restoreIdx = fake.Calls.IndexOf("Restore");
        int showIdx = fake.Calls.IndexOf("Show");
        Assert(restoreIdx >= 0 && showIdx >= 0 && restoreIdx < showIdx,
            "Expected Restore to run before Show for a minimized window");
    }

    private static void TestHiddenAndMinimizedRestoresAfterShow()
    {
        var fake = new FakeWindowForegroundOps
        {
            IsMinimized = true,
            RestoreRequiresShown = true,
            DirectForegroundSucceeds = true,
        };

        bool result = WindowForegroundHelper.BringToFront(fake);

        Assert(result, "Expected BringToFront to return true");
        Assert(!fake.IsMinimized, "Expected window to be unminimized after Show + second Restore");
        Assert(fake.Calls.Count(c => c == "Restore") == 2,
            $"Expected 2 Restore calls when hidden+minimized, got {fake.Calls.Count(c => c == "Restore")}");
    }

    private static void TestAttachThreadInputFallback()
    {
        var fake = new FakeWindowForegroundOps
        {
            DirectForegroundSucceeds = false,
            AttachReturnsTrue = true,
            AttachedForegroundSucceeds = true,
            ForegroundThreadId = 200,
            CurrentThreadId = 100,
        };

        bool result = WindowForegroundHelper.BringToFront(fake);

        Assert(result, "Expected BringToFront to succeed via AttachThreadInput");
        Assert(fake.IsForeground, "Expected window to be foreground");
        Assert(!fake.IsAttached, "AttachThreadInput must be detached in finally");
        Assert(fake.Calls.Contains("AttachThreadInput(100,200,True)"), "Expected attach call");
        Assert(fake.Calls.Contains("AttachThreadInput(100,200,False)"), "Expected detach call");
        Assert(!fake.Calls.Any(c => c.StartsWith("SetAlwaysOnTop", StringComparison.Ordinal)),
            "SetAlwaysOnTop should not be called when AttachThreadInput succeeds");
    }

    private static void TestAlwaysOnTopPulseFallback()
    {
        var fake = new FakeWindowForegroundOps
        {
            DirectForegroundSucceeds = false,
            AttachReturnsTrue = false,
            TopMostForegroundSucceeds = true,
            ForegroundThreadId = 200,
            CurrentThreadId = 100,
        };

        bool result = WindowForegroundHelper.BringToFront(fake);

        Assert(result, "Expected BringToFront to succeed via temporary AlwaysOnTop pulse");
        Assert(fake.IsForeground, "Expected window to be foreground");
        Assert(!fake.IsAlwaysOnTop, "IsAlwaysOnTop must be reset to false after pulse");
        int onIdx = fake.Calls.IndexOf("SetAlwaysOnTop(True)");
        int offIdx = fake.Calls.IndexOf("SetAlwaysOnTop(False)");
        Assert(onIdx >= 0 && offIdx > onIdx,
            "Expected SetAlwaysOnTop(True) followed by SetAlwaysOnTop(False)");
    }

    private static void TestExceptionDuringAttachStillDetaches()
    {
        var fake = new FakeWindowForegroundOps
        {
            DirectForegroundSucceeds = false,
            AttachReturnsTrue = true,
            ThrowOnActivateWhenAttached = true,
            ForegroundThreadId = 200,
            CurrentThreadId = 100,
        };

        bool threw = false;
        try
        {
            WindowForegroundHelper.BringToFront(fake);
        }
        catch (InvalidOperationException)
        {
            threw = true;
        }

        Assert(threw, "Expected exception from Activate to propagate");
        Assert(!fake.IsAttached, "AttachThreadInput must still detach when Activate throws");
        Assert(fake.Calls.Contains("AttachThreadInput(100,200,False)"), "Expected detach call in finally");
    }

    private static void TestExceptionDuringAlwaysOnTopPulseStillResets()
    {
        var fake = new FakeWindowForegroundOps
        {
            DirectForegroundSucceeds = false,
            AttachReturnsTrue = false,
            ThrowOnActivateWhenTopMost = true,
            ForegroundThreadId = 200,
            CurrentThreadId = 100,
        };

        bool threw = false;
        try
        {
            WindowForegroundHelper.BringToFront(fake);
        }
        catch (InvalidOperationException)
        {
            threw = true;
        }

        Assert(threw, "Expected exception from Activate to propagate");
        Assert(!fake.IsAlwaysOnTop, "IsAlwaysOnTop must be reset to false even when Activate throws");
        Assert(fake.Calls.Contains("SetAlwaysOnTop(False)"), "Expected SetAlwaysOnTop(False) in finally");
    }

    private static void TestAlreadyAlwaysOnTopPreserved()
    {
        var fake = new FakeWindowForegroundOps
        {
            IsAlwaysOnTop = true,
            DirectForegroundSucceeds = false,
            AttachReturnsTrue = false,
            TopMostForegroundSucceeds = true,
            ForegroundThreadId = 200,
            CurrentThreadId = 100,
        };

        bool result = WindowForegroundHelper.BringToFront(fake);

        Assert(result, "Expected BringToFront to succeed");
        Assert(fake.IsAlwaysOnTop, "Pre-existing IsAlwaysOnTop=true must not be cleared");
        Assert(!fake.Calls.Contains("SetAlwaysOnTop(False)"),
            "SetAlwaysOnTop(False) must not be called when window was already AlwaysOnTop");
    }

    private static void TestNullOpsThrows()
    {
        bool threw = false;
        try
        {
            WindowForegroundHelper.BringToFront(null!);
        }
        catch (ArgumentNullException)
        {
            threw = true;
        }

        Assert(threw, "Expected ArgumentNullException for null ops");
    }

    private sealed class FakeWindowForegroundOps : IWindowForegroundOps
    {
        public List<string> Calls { get; } = new();
        public bool IsShown { get; private set; }
        public bool IsAttached { get; private set; }

        public bool IsMinimized { get; set; }
        public bool IsAlwaysOnTop { get; set; }
        public bool IsForeground { get; set; }
        public uint ForegroundThreadId { get; set; } = 100;
        public uint CurrentThreadId { get; set; } = 100;

        public bool RestoreRequiresShown { get; set; }
        public bool DirectForegroundSucceeds { get; set; }
        public bool AttachReturnsTrue { get; set; }
        public bool AttachedForegroundSucceeds { get; set; }
        public bool TopMostForegroundSucceeds { get; set; }
        public bool ThrowOnActivateWhenAttached { get; set; }
        public bool ThrowOnActivateWhenTopMost { get; set; }

        public void Restore()
        {
            Calls.Add("Restore");
            if (!RestoreRequiresShown || IsShown)
                IsMinimized = false;
        }

        public void Show()
        {
            Calls.Add("Show");
            IsShown = true;
        }

        public void MoveInZOrderAtTop() => Calls.Add("MoveInZOrderAtTop");

        public void Activate()
        {
            Calls.Add("Activate");
            if (IsAttached && ThrowOnActivateWhenAttached)
                throw new InvalidOperationException("simulated activate failure while attached");
            if (IsAlwaysOnTop && ThrowOnActivateWhenTopMost)
                throw new InvalidOperationException("simulated activate failure while topmost");
        }

        public bool TrySetForeground()
        {
            Calls.Add("TrySetForeground");
            if (DirectForegroundSucceeds ||
                (IsAttached && AttachedForegroundSucceeds) ||
                (IsAlwaysOnTop && TopMostForegroundSucceeds))
            {
                IsForeground = true;
                return true;
            }
            return false;
        }

        public void BringWindowToTop() => Calls.Add("BringWindowToTop");

        public bool AttachThreadInput(uint idAttach, uint idAttachTo, bool attach)
        {
            Calls.Add($"AttachThreadInput({idAttach},{idAttachTo},{attach})");
            if (attach)
            {
                if (!AttachReturnsTrue) return false;
                IsAttached = true;
                return true;
            }
            IsAttached = false;
            return true;
        }

        public void SetAlwaysOnTop(bool value)
        {
            Calls.Add($"SetAlwaysOnTop({value})");
            IsAlwaysOnTop = value;
        }
    }
}
