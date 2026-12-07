// Draw-on-screen overlay for Windows, compiled once with the csc.exe that
// ships with the .NET Framework. A per-pixel-alpha layered window covers the
// desktop; screen capture records it like any other window. It is
// click-through until draw mode is on (Ctrl+Shift+D or a command on stdin).
//
// stdin, one command per line:
//   mode on|off|toggle   tool pen|highlighter|arrow|box   color #rrggbb
//   fade <seconds, 0 keeps drawings>   undo   clear   quit
// stdout, one event per line: ready, state <json>, error <text>
// The process exits when stdin closes, so it never outlives weft.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace WeftInk
{
    class Stroke
    {
        public string Tool;
        public Color Color;
        public float Width;
        public List<PointF> Pts = new List<PointF>();
    }

    static class Native
    {
        [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
        [StructLayout(LayoutKind.Sequential)] public struct SIZE { public int W, H; }
        [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        public struct BLENDFUNCTION { public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat; }
        [StructLayout(LayoutKind.Sequential)]
        public struct BITMAPINFOHEADER
        {
            public int biSize, biWidth, biHeight; public short biPlanes, biBitCount;
            public int biCompression, biSizeImage, biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant;
        }
        [StructLayout(LayoutKind.Sequential)]
        public struct ULWINFO
        {
            public int cbSize; public IntPtr hdcDst, pptDst, psize, hdcSrc, pptSrc; public int crKey;
            public IntPtr pblend; public int dwFlags; public IntPtr prcDirty;
        }

        [DllImport("user32.dll")] public static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr hdcDst, ref POINT pptDst, ref SIZE psize, IntPtr hdcSrc, ref POINT pptSrc, int crKey, ref BLENDFUNCTION pblend, int dwFlags);
        [DllImport("user32.dll")] public static extern bool UpdateLayeredWindowIndirect(IntPtr hwnd, ref ULWINFO info);
        [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
        [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
        [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
        [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
        [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr obj);
        [DllImport("gdi32.dll")] public static extern bool GdiFlush();
        [DllImport("gdi32.dll")] public static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFOHEADER bmi, uint usage, out IntPtr bits, IntPtr section, uint offset);
        [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int index);
        [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hwnd, int index, int value);
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr hwnd, int id, uint mods, uint vk);
        [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hwnd, int id);
        [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("kernel32.dll", EntryPoint = "RtlMoveMemory")] public static extern void Copy(IntPtr dst, IntPtr src, IntPtr len);
    }

    class Overlay : Form
    {
        const int WS_EX_LAYERED = 0x80000, WS_EX_TRANSPARENT = 0x20, WS_EX_TOOLWINDOW = 0x80, WS_EX_TOPMOST = 0x8, WS_EX_NOACTIVATE = 0x08000000;
        const int GWL_EXSTYLE = -20, WM_HOTKEY = 0x312, WM_DPICHANGED = 0x2E0, WM_MOUSEACTIVATE = 0x21;
        static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);

        Rectangle area;               // virtual screen in physical pixels
        IntPtr screenDc, memDc, dib, oldBmp, bits;
        Bitmap frame;                 // wraps the DIB section shown on screen
        Bitmap committed;             // background plus finished strokes
        readonly List<Stroke> strokes = new List<Stroke>();
        Stroke current;
        Rectangle lastShape = Rectangle.Empty;
        bool drawMode, visible, hotkeyOk, fullPresent;
        string tool = "pen";
        Color color = ColorTranslator.FromHtml("#e5484d");
        double fadeSec = 3;
        int alpha = 255;
        DateTime lastInk = DateTime.MinValue;
        IntPtr previousForeground = IntPtr.Zero;
        float scale = 1;
        readonly System.Windows.Forms.Timer fadeTimer = new System.Windows.Forms.Timer();

        public Overlay()
        {
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            KeyPreview = true;
            Text = "weft ink";
            area = SystemInformation.VirtualScreen;
            Bounds = area;
            fadeTimer.Interval = 16;
            fadeTimer.Tick += delegate { FadeTick(); };
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.ExStyle |= WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE;
                return cp;
            }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            Native.SetWindowPos(Handle, HWND_TOPMOST, area.X, area.Y, area.Width, area.Height, 0x10 /* NOACTIVATE */);
            try { scale = Math.Max(1f, Native.GetDpiForWindow(Handle) / 96f); } catch { scale = 1; }
            CreateSurfaces();
            hotkeyOk = Native.RegisterHotKey(Handle, 1, 0x2 | 0x4 | 0x4000 /* CTRL SHIFT NOREPEAT */, (uint)Keys.D);
            Program.Emit("ready " + area.Width + "x" + area.Height + " scale=" + scale.ToString("0.##") + (hotkeyOk ? "" : " hotkey=taken"));
            EmitState();
        }

        void CreateSurfaces()
        {
            DisposeSurfaces();
            var bmi = new Native.BITMAPINFOHEADER();
            bmi.biSize = Marshal.SizeOf(typeof(Native.BITMAPINFOHEADER));
            bmi.biWidth = area.Width;
            bmi.biHeight = -area.Height; // top-down rows
            bmi.biPlanes = 1;
            bmi.biBitCount = 32;
            screenDc = Native.GetDC(IntPtr.Zero);
            memDc = Native.CreateCompatibleDC(screenDc);
            dib = Native.CreateDIBSection(screenDc, ref bmi, 0, out bits, IntPtr.Zero, 0);
            oldBmp = Native.SelectObject(memDc, dib);
            frame = new Bitmap(area.Width, area.Height, area.Width * 4, PixelFormat.Format32bppPArgb, bits);
            committed = new Bitmap(area.Width, area.Height, PixelFormat.Format32bppPArgb);
            Rebuild();
        }

        void DisposeSurfaces()
        {
            if (frame != null) { frame.Dispose(); frame = null; }
            if (committed != null) { committed.Dispose(); committed = null; }
            if (memDc != IntPtr.Zero) { Native.SelectObject(memDc, oldBmp); Native.DeleteDC(memDc); memDc = IntPtr.Zero; }
            if (dib != IntPtr.Zero) { Native.DeleteObject(dib); dib = IntPtr.Zero; }
            if (screenDc != IntPtr.Zero) { Native.ReleaseDC(IntPtr.Zero, screenDc); screenDc = IntPtr.Zero; }
        }

        // Draw mode needs every pixel slightly opaque: fully transparent pixels of
        // a layered window let clicks through to the app underneath. Alpha 1/255
        // is invisible on screen and in the recording.
        Color Background { get { return drawMode ? Color.FromArgb(1, 0, 0, 0) : Color.FromArgb(0, 0, 0, 0); } }

        void Rebuild()
        {
            using (var g = Graphics.FromImage(committed))
            {
                g.CompositingMode = CompositingMode.SourceCopy;
                g.Clear(Background);
                g.CompositingMode = CompositingMode.SourceOver;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                foreach (var s in strokes) DrawStroke(g, s);
            }
            Compose(new Rectangle(0, 0, area.Width, area.Height));
            Present(Rectangle.Empty);
        }

        // Copies the committed layer into the visible frame for one region, then
        // draws the stroke in progress on top.
        void Compose(Rectangle r)
        {
            r.Intersect(new Rectangle(0, 0, area.Width, area.Height));
            if (r.Width <= 0 || r.Height <= 0) return;
            var data = committed.LockBits(r, ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
            try
            {
                long rowBytes = r.Width * 4;
                for (int y = 0; y < r.Height; y++)
                {
                    IntPtr src = new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride);
                    IntPtr dst = new IntPtr(bits.ToInt64() + ((long)(r.Y + y) * area.Width + r.X) * 4);
                    Native.Copy(dst, src, new IntPtr(rowBytes));
                }
            }
            finally { committed.UnlockBits(data); }
            if (current != null)
            {
                using (var g = Graphics.FromImage(frame))
                {
                    g.SetClip(r);
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    DrawStroke(g, current);
                }
            }
        }

        // Pushes the frame to the screen. An empty dirty rectangle means the
        // whole surface changed.
        void Present(Rectangle dirty)
        {
            bool want = drawMode || strokes.Count > 0 || current != null;
            if (!want)
            {
                if (visible) { Native.ShowWindow(Handle, 0); visible = false; }
                return;
            }
            Native.GdiFlush();
            var blend = new Native.BLENDFUNCTION { BlendOp = 0, BlendFlags = 0, SourceConstantAlpha = (byte)alpha, AlphaFormat = 1 };
            var dst = new Native.POINT { X = area.X, Y = area.Y };
            var size = new Native.SIZE { W = area.Width, H = area.Height };
            var src = new Native.POINT();
            if (dirty.IsEmpty || !visible || fullPresent)
            {
                Native.UpdateLayeredWindow(Handle, screenDc, ref dst, ref size, memDc, ref src, 0, ref blend, 2 /* ULW_ALPHA */);
            }
            else
            {
                // Only the changed region is re-uploaded to the compositor.
                var rc = new Native.RECT { L = dirty.Left, T = dirty.Top, R = dirty.Right, B = dirty.Bottom };
                GCHandle hDst = GCHandle.Alloc(dst, GCHandleType.Pinned), hSize = GCHandle.Alloc(size, GCHandleType.Pinned),
                    hSrc = GCHandle.Alloc(src, GCHandleType.Pinned), hBlend = GCHandle.Alloc(blend, GCHandleType.Pinned),
                    hRc = GCHandle.Alloc(rc, GCHandleType.Pinned);
                try
                {
                    var info = new Native.ULWINFO
                    {
                        cbSize = Marshal.SizeOf(typeof(Native.ULWINFO)), hdcDst = screenDc, pptDst = hDst.AddrOfPinnedObject(),
                        psize = hSize.AddrOfPinnedObject(), hdcSrc = memDc, pptSrc = hSrc.AddrOfPinnedObject(), crKey = 0,
                        pblend = hBlend.AddrOfPinnedObject(), dwFlags = 2, prcDirty = hRc.AddrOfPinnedObject()
                    };
                    if (!Native.UpdateLayeredWindowIndirect(Handle, ref info))
                        Native.UpdateLayeredWindow(Handle, screenDc, ref dst, ref size, memDc, ref src, 0, ref blend, 2);
                }
                finally { hDst.Free(); hSize.Free(); hSrc.Free(); hBlend.Free(); hRc.Free(); }
            }
            if (!visible)
            {
                Native.ShowWindow(Handle, 4 /* SW_SHOWNOACTIVATE */);
                Native.SetWindowPos(Handle, HWND_TOPMOST, 0, 0, 0, 0, 0x1 | 0x2 | 0x10);
                visible = true;
            }
        }

        // ---- drawing ----

        float BaseWidth(string t) { return (t == "highlighter" ? 18f : 4f) * scale; }

        static Color WithAlpha(Color c, int a) { return Color.FromArgb(a, c.R, c.G, c.B); }

        void DrawStroke(Graphics g, Stroke s)
        {
            if (s.Pts.Count == 0) return;
            if (s.Tool == "highlighter")
            {
                using (var pen = new Pen(WithAlpha(s.Color, 96), s.Width))
                {
                    pen.StartCap = pen.EndCap = LineCap.Round;
                    pen.LineJoin = LineJoin.Round;
                    using (var path = Smooth(s.Pts)) g.DrawPath(pen, path);
                }
                return;
            }
            using (var pen = new Pen(s.Color, s.Width))
            {
                pen.StartCap = pen.EndCap = LineCap.Round;
                pen.LineJoin = LineJoin.Round;
                PointF a = s.Pts[0], b = s.Pts[s.Pts.Count - 1];
                if (s.Tool == "box")
                {
                    float x = Math.Min(a.X, b.X), y = Math.Min(a.Y, b.Y), w = Math.Abs(b.X - a.X), h = Math.Abs(b.Y - a.Y);
                    float r = Math.Min(8 * scale, Math.Min(w, h) / 2);
                    using (var path = new GraphicsPath())
                    {
                        if (r < 1) path.AddRectangle(new RectangleF(x, y, Math.Max(w, 0.5f), Math.Max(h, 0.5f)));
                        else
                        {
                            path.AddArc(x, y, 2 * r, 2 * r, 180, 90);
                            path.AddArc(x + w - 2 * r, y, 2 * r, 2 * r, 270, 90);
                            path.AddArc(x + w - 2 * r, y + h - 2 * r, 2 * r, 2 * r, 0, 90);
                            path.AddArc(x, y + h - 2 * r, 2 * r, 2 * r, 90, 90);
                            path.CloseFigure();
                        }
                        g.DrawPath(pen, path);
                    }
                }
                else if (s.Tool == "arrow")
                {
                    float dx = b.X - a.X, dy = b.Y - a.Y, len = (float)Math.Sqrt(dx * dx + dy * dy);
                    g.DrawLine(pen, a, b);
                    if (len > 2)
                    {
                        float head = Math.Min(18 * scale, len * 0.4f), ang = (float)Math.Atan2(dy, dx);
                        for (int side = -1; side <= 1; side += 2)
                        {
                            double t = ang + Math.PI + side * 0.5;
                            g.DrawLine(pen, b, new PointF(b.X + head * (float)Math.Cos(t), b.Y + head * (float)Math.Sin(t)));
                        }
                    }
                }
                else
                {
                    if (s.Pts.Count == 1)
                        using (var br = new SolidBrush(s.Color)) g.FillEllipse(br, a.X - s.Width / 2, a.Y - s.Width / 2, s.Width, s.Width);
                    else using (var path = Smooth(s.Pts)) g.DrawPath(pen, path);
                }
            }
        }

        // Quadratic smoothing through midpoints, expressed as cubic Beziers.
        static GraphicsPath Smooth(List<PointF> p)
        {
            var path = new GraphicsPath();
            if (p.Count < 3)
            {
                path.AddLine(p[0], p[p.Count - 1]);
                return path;
            }
            PointF start = p[0];
            for (int i = 1; i < p.Count - 1; i++)
            {
                PointF c = p[i], end = new PointF((p[i].X + p[i + 1].X) / 2, (p[i].Y + p[i + 1].Y) / 2);
                PointF c1 = new PointF(start.X + 2f / 3 * (c.X - start.X), start.Y + 2f / 3 * (c.Y - start.Y));
                PointF c2 = new PointF(end.X + 2f / 3 * (c.X - end.X), end.Y + 2f / 3 * (c.Y - end.Y));
                path.AddBezier(start, c1, c2, end);
                start = end;
            }
            path.AddLine(start, p[p.Count - 1]);
            return path;
        }

        Rectangle StrokeBounds(Stroke s, int from)
        {
            if (s.Tool == "box" || s.Tool == "arrow") from = 0;
            float minX = float.MaxValue, minY = float.MaxValue, maxX = float.MinValue, maxY = float.MinValue;
            int first = s.Tool == "box" || s.Tool == "arrow" ? 0 : Math.Max(0, from);
            for (int i = first; i < s.Pts.Count; i++)
            {
                if (s.Tool != "box" && s.Tool != "arrow" || i == 0 || i == s.Pts.Count - 1)
                {
                    minX = Math.Min(minX, s.Pts[i].X); minY = Math.Min(minY, s.Pts[i].Y);
                    maxX = Math.Max(maxX, s.Pts[i].X); maxY = Math.Max(maxY, s.Pts[i].Y);
                }
            }
            int pad = (int)Math.Ceiling(s.Width + 20 * scale);
            return Rectangle.FromLTRB((int)minX - pad, (int)minY - pad, (int)maxX + pad + 1, (int)maxY + pad + 1);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (!drawMode) return;
            if (e.Button == MouseButtons.Right) { SetMode(false); return; }
            if (e.Button != MouseButtons.Left) return;
            // Drawing during a fade-out starts a fresh set instead of reviving it.
            if (alpha < 255) { fadeTimer.Stop(); alpha = 255; strokes.Clear(); Rebuild(); }
            current = new Stroke { Tool = tool, Color = color, Width = BaseWidth(tool) };
            current.Pts.Add(new PointF(e.X, e.Y));
            if (tool == "box" || tool == "arrow") current.Pts.Add(new PointF(e.X, e.Y));
            lastShape = StrokeBounds(current, 0);
            Capture = true;
            Compose(lastShape);
            Present(lastShape);
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            if (current == null) return;
            var pt = new PointF(e.X, e.Y);
            var last = current.Pts[current.Pts.Count - 1];
            if (current.Tool == "box" || current.Tool == "arrow") current.Pts[current.Pts.Count - 1] = pt;
            else
            {
                if (Math.Abs(pt.X - last.X) + Math.Abs(pt.Y - last.Y) < 1.5f) return;
                current.Pts.Add(pt);
            }
            // The last three points cover every pixel the smoothed tail can change.
            var now = StrokeBounds(current, current.Pts.Count - 3);
            var dirty = current.Tool == "box" || current.Tool == "arrow" ? Rectangle.Union(lastShape, now) : now;
            lastShape = now;
            Compose(dirty);
            Present(dirty);
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            if (current == null || e.Button != MouseButtons.Left) return;
            Capture = false;
            var s = current;
            current = null;
            strokes.Add(s);
            using (var g = Graphics.FromImage(committed)) { g.SmoothingMode = SmoothingMode.AntiAlias; DrawStroke(g, s); }
            lastInk = DateTime.UtcNow;
            ScheduleFade();
            EmitState();
        }

        protected override void OnKeyDown(KeyEventArgs e)
        {
            if (!drawMode) return;
            Keys k = e.KeyCode;
            if (k == Keys.Escape) SetMode(false);
            else if (k == Keys.Z && e.Control || k == Keys.Back) Undo();
            else if (k == Keys.C || k == Keys.Delete) Clear();
            else if (k == Keys.P) SetTool("pen");
            else if (k == Keys.H) SetTool("highlighter");
            else if (k == Keys.A) SetTool("arrow");
            else if (k == Keys.B || k == Keys.R) SetTool("box");
            else if (k >= Keys.D1 && k <= Keys.D5) SetColor(Program.Palette[k - Keys.D1]);
            e.Handled = true;
        }

        // ---- state ----

        public void SetMode(bool on)
        {
            if (on == drawMode) return;
            drawMode = on;
            int ex = Native.GetWindowLong(Handle, GWL_EXSTYLE);
            if (on)
            {
                previousForeground = Native.GetForegroundWindow();
                ex &= ~(WS_EX_TRANSPARENT | WS_EX_NOACTIVATE);
            }
            else
            {
                ex |= WS_EX_TRANSPARENT | WS_EX_NOACTIVATE;
                if (current != null) OnMouseUp(new MouseEventArgs(MouseButtons.Left, 1, 0, 0, 0));
            }
            Native.SetWindowLong(Handle, GWL_EXSTYLE, ex);
            Rebuild();
            if (on)
            {
                Native.SetForegroundWindow(Handle);
                Activate();
                Cursor = Cursors.Cross;
            }
            else
            {
                Cursor = Cursors.Default;
                if (previousForeground != IntPtr.Zero) Native.SetForegroundWindow(previousForeground);
                ScheduleFade();
            }
            EmitState();
        }

        void SetTool(string t) { tool = t; EmitState(); }
        void SetColor(string hex) { try { color = ColorTranslator.FromHtml(hex); } catch { } EmitState(); }

        void Undo()
        {
            if (strokes.Count == 0) return;
            strokes.RemoveAt(strokes.Count - 1);
            Rebuild();
            EmitState();
        }

        void Clear()
        {
            fadeTimer.Stop();
            alpha = 255;
            strokes.Clear();
            current = null;
            Rebuild();
            EmitState();
        }

        void ScheduleFade()
        {
            if (fadeSec <= 0 || strokes.Count == 0) return;
            fadeTimer.Start();
        }

        // All strokes fade together once nothing has been drawn for fadeSec,
        // which keeps a circle and its arrow on screen as one thought.
        void FadeTick()
        {
            if (current != null || fadeSec <= 0 || strokes.Count == 0) { fadeTimer.Stop(); alpha = 255; return; }
            double idle = (DateTime.UtcNow - lastInk).TotalSeconds;
            if (idle < fadeSec) return;
            double t = Math.Min(1, (idle - fadeSec) / 0.4);
            alpha = (int)Math.Round(255 * (1 - t));
            if (t >= 1)
            {
                fadeTimer.Stop();
                alpha = 255;
                strokes.Clear();
                Rebuild();
                EmitState();
                return;
            }
            Present(Rectangle.Empty);
        }

        public void Command(string line)
        {
            string[] a = line.Trim().Split(new[] { ' ' }, 2);
            string cmd = a[0].ToLowerInvariant(), arg = a.Length > 1 ? a[1].Trim() : "";
            int before = emitted;
            switch (cmd)
            {
                case "mode": SetMode(arg == "toggle" ? !drawMode : arg == "on"); break;
                case "tool": if (arg == "pen" || arg == "highlighter" || arg == "arrow" || arg == "box") SetTool(arg); break;
                case "color": SetColor(arg); break;
                case "fade":
                    double f;
                    if (double.TryParse(arg, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out f)) fadeSec = Math.Max(0, f);
                    if (fadeSec > 0) { lastInk = DateTime.UtcNow; ScheduleFade(); } else { fadeTimer.Stop(); alpha = 255; Present(Rectangle.Empty); }
                    EmitState();
                    break;
                case "undo": Undo(); break;
                case "clear": Clear(); break;
                case "state": EmitState(); break;
                case "full-present": fullPresent = arg == "on"; EmitState(); break; // benchmarking only
                case "stroke":
                    // "stroke x,y x,y ..." replays a drag in screen pixels through
                    // the same mouse handlers, for scripted demos and tests.
                    var pts = new List<Point>();
                    foreach (var tok in arg.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries))
                    {
                        var xy = tok.Split(',');
                        int x, y;
                        if (xy.Length == 2 && int.TryParse(xy[0], out x) && int.TryParse(xy[1], out y)) pts.Add(new Point(x - area.X, y - area.Y));
                    }
                    if (pts.Count == 0 || !drawMode) break;
                    OnMouseDown(new MouseEventArgs(MouseButtons.Left, 1, pts[0].X, pts[0].Y, 0));
                    for (int i = 1; i < pts.Count; i++) OnMouseMove(new MouseEventArgs(MouseButtons.Left, 0, pts[i].X, pts[i].Y, 0));
                    OnMouseUp(new MouseEventArgs(MouseButtons.Left, 1, pts[pts.Count - 1].X, pts[pts.Count - 1].Y, 0));
                    break;
                case "quit": Shutdown(); return;
            }
            // Every command answers with exactly one state line at least.
            if (emitted == before) EmitState();
        }

        int emitted;

        void EmitState()
        {
            emitted++;
            Program.Emit("state {\"drawing\":" + (drawMode ? "true" : "false") + ",\"tool\":\"" + tool + "\",\"color\":\"" +
                ColorTranslator.ToHtml(Color.FromArgb(color.R, color.G, color.B)).ToLowerInvariant() + "\",\"fade\":" +
                fadeSec.ToString(System.Globalization.CultureInfo.InvariantCulture) + ",\"strokes\":" + strokes.Count +
                ",\"hotkey\":" + (hotkeyOk ? "true" : "false") + "}");
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WM_HOTKEY) { SetMode(!drawMode); return; }
            if (m.Msg == WM_DPICHANGED) { m.Result = IntPtr.Zero; return; } // keep physical-pixel bounds
            base.WndProc(ref m);
        }

        // The form is never shown through WinForms (Present shows the raw
        // window when there is something to draw), so shut down explicitly.
        public void Shutdown()
        {
            if (hotkeyOk) Native.UnregisterHotKey(Handle, 1);
            hotkeyOk = false;
            fadeTimer.Stop();
            DisposeSurfaces();
            DestroyHandle();
            Application.ExitThread();
        }

        public void ScreenChanged()
        {
            var a = SystemInformation.VirtualScreen;
            if (a == area) return;
            area = a;
            Native.SetWindowPos(Handle, HWND_TOPMOST, area.X, area.Y, area.Width, area.Height, 0x10);
            strokes.Clear();
            CreateSurfaces();
        }
    }

    static class Program
    {
        public static readonly string[] Palette = { "#e5484d", "#ffd60a", "#3b82f6", "#22c55e", "#ffffff" };
        static readonly object outLock = new object();

        public static void Emit(string line)
        {
            lock (outLock) { Console.Out.WriteLine(line); Console.Out.Flush(); }
        }

        [STAThread]
        static void Main()
        {
            try { if (!Native.SetProcessDpiAwarenessContext(new IntPtr(-4))) Native.SetProcessDPIAware(); }
            catch { try { Native.SetProcessDPIAware(); } catch { } }
            Application.EnableVisualStyles();
            var form = new Overlay();
            var reader = new Thread(delegate ()
            {
                string line;
                try
                {
                    while ((line = Console.In.ReadLine()) != null)
                    {
                        string l = line;
                        if (form.IsHandleCreated) form.BeginInvoke(new Action(delegate { form.Command(l); }));
                    }
                }
                catch { }
                try { form.BeginInvoke(new Action(form.Shutdown)); } catch { Environment.Exit(0); }
            });
            reader.IsBackground = true;
            Microsoft.Win32.SystemEvents.DisplaySettingsChanged += delegate { form.BeginInvoke(new Action(form.ScreenChanged)); };
            try
            {
                IntPtr created = form.Handle; // creates the window without showing it
                reader.Start();
                Application.Run();
            }
            catch (Exception ex) { Emit("error " + ex.Message.Replace('\n', ' ')); }
        }
    }
}
