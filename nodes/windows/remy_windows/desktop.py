"""This PC's hands and eyes: Win32 input (SendInput), screen capture, windows
and UI Automation reads. Coordinates in and out are the primary display's
logical pixels, the same space the screenshot is in.

Every function here must run on the desktop thread (see tools.DesktopThread):
UI Automation is COM, and one thread keeps input in order.
"""

from __future__ import annotations

import ctypes
import ntpath
import os
import time
from ctypes import wintypes

from .frames import png_bytes
from .policy import Element, Focus, WindowInfo

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
shcore = ctypes.WinDLL("shcore")
dwmapi = ctypes.WinDLL("dwmapi")

user32.WindowFromPoint.argtypes = [wintypes.POINT]
user32.WindowFromPoint.restype = wintypes.HWND
user32.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
user32.FindWindowExW.argtypes = [wintypes.HWND, wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR]
user32.FindWindowExW.restype = wintypes.HWND
user32.GetAncestor.restype = wintypes.HWND
user32.GetForegroundWindow.restype = wintypes.HWND
user32.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
user32.GetWindow.restype = wintypes.HWND
user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.IsWindowVisible.argtypes = [wintypes.HWND]
user32.IsWindow.argtypes = [wintypes.HWND]
user32.IsIconic.argtypes = [wintypes.HWND]
user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
user32.SetForegroundWindow.argtypes = [wintypes.HWND]
user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
user32.MonitorFromPoint.argtypes = [wintypes.POINT, wintypes.DWORD]
user32.MonitorFromPoint.restype = wintypes.HMONITOR
user32.VkKeyScanW.argtypes = [wintypes.WCHAR]
user32.VkKeyScanW.restype = ctypes.c_short
kernel32.OpenProcess.restype = wintypes.HANDLE
kernel32.QueryFullProcessImageNameW.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                                ctypes.POINTER(wintypes.DWORD)]
dwmapi.DwmGetWindowAttribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]

OWN_PID = os.getpid()


def is_elevated() -> bool:
    """True when this process runs as administrator (elevated), which Remy refuses to do."""
    return bool(ctypes.WinDLL("shell32").IsUserAnAdmin())


def make_dpi_aware() -> None:
    """Per-monitor v2, so Win32 reports physical pixels. Qt asks for the same."""
    if not user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4)):
        shcore.SetProcessDpiAwareness(2)


# ---------------------------------------------------------------- display

def primary_scale() -> float:
    monitor = user32.MonitorFromPoint(wintypes.POINT(0, 0), 1)
    dpi_x, dpi_y = ctypes.c_uint(), ctypes.c_uint()
    if shcore.GetDpiForMonitor(monitor, 0, ctypes.byref(dpi_x), ctypes.byref(dpi_y)) != 0:
        return 1.0
    return dpi_x.value / 96


def primary_physical() -> tuple[int, int]:
    return user32.GetSystemMetrics(0), user32.GetSystemMetrics(1)


def primary_logical() -> tuple[int, int]:
    width, height = primary_physical()
    scale = primary_scale()
    return round(width / scale), round(height / scale)


def to_physical(x: float, y: float) -> tuple[int, int]:
    scale = primary_scale()
    width, height = primary_physical()
    return (min(max(round(x * scale), 0), width - 1), min(max(round(y * scale), 0), height - 1))


def capture_image(redact: list[tuple[float, float, float, float]] = ()):
    """The primary display at its logical resolution with each redact rect (logical
    left, top, right, bottom) blacked out. Layered windows (Remy's cursor overlay) aren't
    captured, and the consent prompt excludes itself from capture, so the brain never sees either."""
    from PIL import ImageDraw, ImageGrab

    width, height = primary_physical()
    image = ImageGrab.grab(bbox=(0, 0, width, height), all_screens=False)
    logical = primary_logical()
    if image.size != logical:
        image = image.resize(logical)
    draw = ImageDraw.Draw(image)
    for left, top, right, bottom in redact:
        draw.rectangle((left, top, right, bottom), fill="black")
    return image


def screenshot_png(redact: list[tuple[float, float, float, float]] = ()) -> bytes:
    return png_bytes(capture_image(redact))


# ---------------------------------------------------------------- windows

def _text(hwnd: int) -> str:
    length = user32.GetWindowTextLengthW(hwnd)
    buffer = ctypes.create_unicode_buffer(length + 1)
    user32.GetWindowTextW(hwnd, buffer, length + 1)
    return buffer.value


def _class(hwnd: int) -> str:
    buffer = ctypes.create_unicode_buffer(256)
    user32.GetClassNameW(hwnd, buffer, 256)
    return buffer.value


def _pid(hwnd: int) -> int:
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return pid.value


def _process_image(pid: int) -> str:
    handle = kernel32.OpenProcess(0x1000, False, pid)
    if not handle:
        return ""
    try:
        size = wintypes.DWORD(1024)
        buffer = ctypes.create_unicode_buffer(size.value)
        if not kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
            return ""
        return buffer.value
    finally:
        kernel32.CloseHandle(handle)


def process_name(pid: int) -> str:
    return ntpath.basename(_process_image(pid))


def _app_id(pid: int) -> str:
    """A packaged app's AppUserModelID, "" for a desktop app or when it can't be read."""
    handle = kernel32.OpenProcess(0x1000, False, pid)
    if not handle:
        return ""
    try:
        size = wintypes.UINT(256)
        buffer = ctypes.create_unicode_buffer(size.value)
        return buffer.value if kernel32.GetApplicationUserModelId(handle, ctypes.byref(size), buffer) == 0 else ""
    except (AttributeError, OSError):
        return ""
    finally:
        kernel32.CloseHandle(handle)


def _window_app_pid(hwnd: int) -> int:
    pid = _pid(hwnd)
    if process_name(pid).lower() == "applicationframehost.exe":
        child = user32.FindWindowExW(hwnd, None, "Windows.UI.Core.CoreWindow", None)
        if child:
            return _pid(child) or pid
    return pid


def app_window_matches(hwnd: int, app_path: str) -> bool:
    """Verify a Start entry by its AppUserModelID or full executable path, never by a window title."""
    pid = _window_app_pid(hwnd)
    if not pid:
        return False
    app_id = _app_id(pid)
    if app_id and app_id.casefold() == app_path.casefold():
        return True
    if ntpath.isabs(app_path) and app_path.lower().endswith(".exe"):
        return ntpath.normcase(_process_image(pid)) == ntpath.normcase(app_path)
    import pywintypes
    from win32com.propsys import propsys, pscon

    try:
        store = propsys.SHGetPropertyStoreForWindow(hwnd, propsys.IID_IPropertyStore)
        window_id = store.GetValue(pscon.PKEY_AppUserModel_ID).GetValue()
    except pywintypes.com_error:
        return False
    return isinstance(window_id, str) and window_id.casefold() == app_path.casefold()


def front_app(hwnd: int | None = None) -> tuple[str, str | None]:
    """The app a step acts on, for an asking: hwnd's top-level window when the step's target is known,
    else the foreground window. A packaged app's AppUserModelID, else its program's file name (for a
    packaged app in ApplicationFrameHost, the app inside it); and, when it's a browser, the host its
    address bar shows (see policy.page_host), else None. Nothing is guessed."""
    from .policy import BROWSERS, page_host

    hwnd = hwnd or foreground_hwnd()
    pid = _window_app_pid(hwnd) if hwnd else 0
    process = process_name(pid) if pid else ""
    app = (_app_id(pid) if pid else "") or process
    if process.lower() not in BROWSERS:
        return app, None
    try:
        from pywinauto.uia_defines import get_elem_interface
        from pywinauto.uia_element_info import UIAElementInfo

        for element in UIAElementInfo(hwnd).descendants(control_type="Edit"):
            if element.class_name == "OmniboxViewViews" or element.automation_id in ("urlbar-input", "addressEditBox"):
                return app, page_host(str(get_elem_interface(element.element, "Value").CurrentValue))
    except Exception:
        return app, None
    return app, None


def window_info(hwnd: int | None) -> WindowInfo | None:
    if not hwnd:
        return None
    pid = _pid(hwnd)
    class_name = _class(hwnd)
    return WindowInfo(pid=pid, process=process_name(pid), class_name=class_name, title=_text(hwnd), hwnd=int(hwnd),
                      password_field=class_name == "#32770" and _has_password_field(hwnd))


def _has_password_field(hwnd: int) -> bool:
    from pywinauto.uia_element_info import UIAElementInfo

    try:
        for element in UIAElementInfo(hwnd).descendants(control_type="Edit")[:20]:
            if element.element.CurrentIsPassword:
                return True
    except Exception:
        pass
    return False


user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]


def window_rect(hwnd: int) -> tuple[float, float, float, float]:
    rect = wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(rect))
    scale = primary_scale()
    return rect.left / scale, rect.top / scale, rect.right / scale, rect.bottom / scale


def foreground_hwnd() -> int:
    return int(user32.GetForegroundWindow() or 0)


def root_window_at(x: float, y: float) -> int | None:
    px, py = to_physical(x, y)
    hwnd = user32.WindowFromPoint(wintypes.POINT(px, py))
    return user32.GetAncestor(hwnd, 2) if hwnd else None


def window_at(x: float, y: float) -> WindowInfo | None:
    return window_info(root_window_at(x, y))


def foreground() -> WindowInfo | None:
    return window_info(user32.GetForegroundWindow())


def _cloaked(hwnd: int) -> bool:
    value = ctypes.c_int(0)
    dwmapi.DwmGetWindowAttribute(hwnd, 14, ctypes.byref(value), ctypes.sizeof(value))
    return value.value != 0


def _enum_visible(app_windows_only: bool) -> list[int]:
    found: list[int] = []
    callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def collect(hwnd, _):
        if user32.IsWindowVisible(hwnd) and not _cloaked(hwnd) and (not app_windows_only or (
                not user32.GetWindow(hwnd, 4) and not user32.GetWindowLongW(hwnd, -20) & 0x80
                and user32.GetWindowTextLengthW(hwnd) > 0)):
            found.append(hwnd)
        return True

    user32.EnumWindows(callback(collect), 0)
    return found


def visible_windows() -> list[tuple[int, WindowInfo]]:
    """Every visible top-level window, popups and tool windows included, for screenshot redaction."""
    return [(hwnd, info) for hwnd in _enum_visible(False) if (info := window_info(hwnd))]


def top_windows() -> list[tuple[int, WindowInfo]]:
    """Visible app windows, front to back, other than Remy's own."""
    found = _enum_visible(True)
    windows = []
    for hwnd in found:
        info = window_info(hwnd)
        if info and info.pid != OWN_PID and info.class_name not in ("Progman", "WorkerW"):
            windows.append((hwnd, info))
    return windows


def is_window(hwnd: int) -> bool:
    return bool(user32.IsWindow(hwnd))


def focus(hwnd: int) -> bool:
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, 9)
    user32.SetForegroundWindow(hwnd)
    for _ in range(10):
        if user32.GetForegroundWindow() == hwnd:
            return True
        time.sleep(0.05)
    return False


# ---------------------------------------------------------------- UI Automation

_LABELLED_PARENTS = {"Button", "Hyperlink", "MenuItem", "SplitButton", "ListItem", "TabItem", "CheckBox"}


def _element(element) -> Element:
    parent = element.parent
    return Element(name=(element.name or "").strip(), control_type=element.control_type or "",
                   class_name=element.class_name or "", container=(parent.control_type or "") if parent else "",
                   container_name=(parent.name or "").strip() if parent else "")


def element_at(x: float, y: float) -> Element:
    """The control under the point, what a click there presses: the hit element, or for any part inside
    a named button, link, list item or menu item (text, an image, a details-view cell), that control. In a browser the hit element
    is the page's own element, with its accessible name. Element() (no type) when it can't be read."""
    from pywinauto.uia_element_info import UIAElementInfo

    px, py = to_physical(x, y)
    try:
        element = UIAElementInfo.from_point(px, py)
        if element.control_type not in _LABELLED_PARENTS or not (element.name or "").strip():
            parent = element.parent
            for _ in range(2):
                if parent is None:
                    break
                if parent.control_type in _LABELLED_PARENTS and (parent.name or "").strip():
                    return _element(parent)
                parent = parent.parent
        return _element(element)
    except Exception:
        return Element()


def _menu_class(element) -> str:
    """The class of the top-level window a menu item's menu is in, "" when it can't be told."""
    try:
        for _ in range(8):
            if element is None:
                return ""
            if element.handle:
                return _class(user32.GetAncestor(element.handle, 2) or element.handle)
            element = element.parent
    except Exception:
        return ""
    return ""


ASSOCF_NOTRUNCATE, ASSOCF_INIT_IGNOREUNKNOWN = 0x20, 0x400
ASSOCSTR_EXECUTABLE, ASSOCSTR_APPID = 2, 21


def open_handler(extension: str) -> str:
    """Who opens a file of this type by its default verb, from AssocQueryString: the app id and the
    program's file name, lowercased and joined by "|" (Photos' app id for .png, "pyw.exe" for .pyw, "%1"
    for a type that runs itself). "" when Windows can't say."""
    query = ctypes.windll.shlwapi.AssocQueryStringW
    query.argtypes = [ctypes.c_uint, ctypes.c_uint, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPWSTR,
                      ctypes.POINTER(wintypes.DWORD)]
    found = []
    for what in (ASSOCSTR_APPID, ASSOCSTR_EXECUTABLE):
        size = wintypes.DWORD(2048)
        buffer = ctypes.create_unicode_buffer(2048)
        if query(ASSOCF_NOTRUNCATE | ASSOCF_INIT_IGNOREUNKNOWN, what, extension, None, buffer, ctypes.byref(size)) == 0:
            value = buffer.value.strip().strip('"').lower()
            found.append(value.rsplit("\\", 1)[-1] if what == ASSOCSTR_EXECUTABLE else value)
    return "|".join(v for v in found if v)


def shell_folder_at(x: float, y: float) -> str | None:
    """The folder an Explorer window or the desktop under the point shows, which a drop there lands in:
    its path, "" for a folder view it can't read (a file dialog's), None when the point isn't on one."""
    root = root_window_at(x, y) or 0
    kind = _class(root)
    if kind not in ("CabinetWClass", "ExploreWClass", "Progman", "WorkerW", "#32770"):
        return None
    if kind == "#32770":
        return ""
    try:
        import win32com.client

        shell = win32com.client.Dispatch("Shell.Application")
        if kind in ("Progman", "WorkerW"):
            return str(shell.NameSpace(0x10).Self.Path)
        for window in shell.Windows():
            if int(window.HWND) == int(root):
                return str(window.Document.Folder.Self.Path)
    except Exception:
        return ""
    return ""


def selected_paths() -> str:
    """The foreground window's selected shell items (see shell_paths): what a menu's Open would open."""
    return shell_paths(foreground_hwnd())


SHELL_VIEW_CLASSES = {"UIItemsView", "SHELLDLL_DefView", "DirectUIHWND", "Progman", "WorkerW"}


def _is_shell_item(element) -> bool:
    """A list item in Explorer, on the desktop or in a file dialog."""
    try:
        if element.control_type != "ListItem":
            return False
        parent = element.parent
        for _ in range(4):
            if parent is None:
                return False
            if parent.class_name in SHELL_VIEW_CLASSES:
                return True
            parent = parent.parent
    except Exception:
        return False
    return False


def shell_paths(root: int, name: str | None = None) -> str:
    """What the shell says an item in the Explorer window (or the desktop) root is, by real path: the
    items called name, or the selection when name is None, as full paths joined by "|", a folder's
    ending in a backslash. Explorer hides known extensions, so a display name can match several files
    ("x" for x.bat and x.txt), and all of them are listed. "" when it can't be told (a file dialog)."""
    try:
        import win32com.client

        shell = win32com.client.Dispatch("Shell.Application")
        if _class(root) in ("Progman", "WorkerW"):
            views = [(shell.NameSpace(0), None)]
        else:
            views = [(window.Document.Folder, window.Document) for window in shell.Windows()
                     if int(window.HWND) == int(root)]
        items = []
        for folder, document in views:
            if name is None:
                items += list(document.SelectedItems()) if document is not None else []
                continue
            for index, item in enumerate(folder.Items()):
                if index >= 5000:
                    break
                if item.Name == name:
                    items.append(item)
        return "|".join(str(item.Path) + ("\\" if item.IsFolder else "") for item in items)
    except Exception:
        return ""


def shell_item_at(x: float, y: float) -> str | None:
    """The shell item under the point (a double-click there opens it), by its real paths (see
    shell_paths); None when the point isn't on one."""
    from pywinauto.uia_element_info import UIAElementInfo

    px, py = to_physical(x, y)
    try:
        element = UIAElementInfo.from_point(px, py)
        for _ in range(2):
            if element is None:
                return None
            if _is_shell_item(element):
                return shell_paths(root_window_at(x, y) or 0, element.name or "")
            element = element.parent
    except Exception:
        return None
    return None


def focused_element() -> Focus:
    """The focused control: its name, type, class, automation id, whether it's a password box, and
    its value when it's an edit box (for the browser's address bar)."""
    from pywinauto.uia_defines import IUIA
    from pywinauto.uia_element_info import UIAElementInfo

    try:
        raw = IUIA().get_focused_element()
        if raw is None:
            return Focus()
        element = UIAElementInfo(raw)
        secure = bool(raw.CurrentIsPassword)
        value = None
        if element.control_type == "Edit" and not secure:
            try:
                from pywinauto.uia_defines import get_elem_interface

                value = str(get_elem_interface(raw, "Value").CurrentValue)
            except Exception:
                value = None
        shell_item = _is_shell_item(element)
        menu_item = element.control_type == "MenuItem"
        parent = element.parent
        return Focus(name=(element.name or "").strip(), control_type=element.control_type or "",
                     class_name=element.class_name or "", automation_id=element.automation_id or "",
                     secure=secure, value=value, shell_item=shell_item,
                     item_path=shell_paths(foreground_hwnd()) if shell_item else "",
                     container=(parent.control_type or "") if parent else "",
                     container_name=(parent.name or "").strip() if parent else "",
                     menu_class=_menu_class(element) if menu_item else "")
    except Exception:
        return Focus()


def terminal_text() -> str | None:
    """The focused terminal's whole text (a console, a terminal or an IDE's terminal), through UI
    Automation's Text pattern (or the Value pattern for an edit box), to bind a yes to: Enter is refused
    if it changed. Never parsed for a command. None when it can't be read."""
    from pywinauto.uia_defines import IUIA, get_elem_interface

    try:
        raw = IUIA().get_focused_element()
        if raw is None or raw.CurrentIsPassword:
            return None
        try:
            text = str(get_elem_interface(raw, "Text").DocumentRange.GetText(-1))
        except Exception:
            text = str(get_elem_interface(raw, "Value").CurrentValue)
    except Exception:
        return None
    return text[-20000:]


def dialog_text(hwnd: int) -> str:
    """A window's title and the static text in it: what a Yes or OK there agrees to."""
    from pywinauto.uia_element_info import UIAElementInfo

    try:
        root = UIAElementInfo(hwnd)
        texts = [root.name or ""] + [t.name or "" for t in root.descendants(control_type="Text")[:40]]
        return " ".join(t for t in texts if t)[:2000]
    except Exception:
        return ""


# ---------------------------------------------------------------- input

class _MouseInput(ctypes.Structure):
    _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG), ("mouseData", wintypes.DWORD),
                ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t)]


class _KeybdInput(ctypes.Structure):
    _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD), ("dwFlags", wintypes.DWORD),
                ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t)]


class _HardwareInput(ctypes.Structure):
    _fields_ = [("uMsg", wintypes.DWORD), ("wParamL", wintypes.WORD), ("wParamH", wintypes.WORD)]


class _InputUnion(ctypes.Union):
    _fields_ = [("mi", _MouseInput), ("ki", _KeybdInput), ("hi", _HardwareInput)]


class _Input(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("u", _InputUnion)]


user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(_Input), ctypes.c_int]

VK = {
    "backspace": 0x08, "tab": 0x09, "enter": 0x0D, "shift": 0x10, "ctrl": 0x11, "alt": 0x12, "pause": 0x13,
    "capslock": 0x14, "escape": 0x1B, "space": 0x20, "pageup": 0x21, "pagedown": 0x22, "end": 0x23,
    "home": 0x24, "left": 0x25, "up": 0x26, "right": 0x27, "down": 0x28, "printscreen": 0x2C, "insert": 0x2D,
    "delete": 0x2E, "win": 0x5B, "apps": 0x5D, "menu": 0x5D,
    "volume_mute": 0xAD, "volume_down": 0xAE, "volume_up": 0xAF, "media_next": 0xB0, "media_previous": 0xB1,
    "media_play_pause": 0xB3,
    **{f"f{n}": 0x6F + n for n in range(1, 25)},
}
_EXTENDED = {0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5D,
             0xAD, 0xAE, 0xAF, 0xB0, 0xB1, 0xB3}


def _key(vk: int, up: bool) -> _Input:
    flags = (0x2 if up else 0) | (0x1 if vk in _EXTENDED else 0)
    return _Input(type=1, u=_InputUnion(ki=_KeybdInput(wVk=vk, wScan=0, dwFlags=flags, time=0, dwExtraInfo=0)))


def _unicode(unit: int, up: bool) -> _Input:
    return _Input(type=1, u=_InputUnion(ki=_KeybdInput(wVk=0, wScan=unit, dwFlags=0x4 | (0x2 if up else 0),
                                                       time=0, dwExtraInfo=0)))


def _mouse(flags: int, data: int = 0) -> _Input:
    return _Input(type=0, u=_InputUnion(mi=_MouseInput(dx=0, dy=0, mouseData=data & 0xFFFFFFFF, dwFlags=flags,
                                                       time=0, dwExtraInfo=0)))


def _send(*events: _Input) -> None:
    array = (_Input * len(events))(*events)
    if user32.SendInput(len(events), array, ctypes.sizeof(_Input)) != len(events):
        raise OSError("Windows did not accept all input events.")


def vk_for(name: str) -> tuple[int, bool]:
    """A key name's virtual-key code, and whether a character needs Shift."""
    if name in VK:
        return VK[name], False
    if len(name) == 1:
        scan = user32.VkKeyScanW(name)
        if scan != -1:
            return scan & 0xFF, bool(scan & 0x100)
    raise ValueError(f"Unknown key {name!r}.")


def move(x: float, y: float) -> None:
    px, py = to_physical(x, y)
    if not user32.SetCursorPos(px, py):
        raise OSError("Windows did not move the pointer.")


_BUTTONS = {"left": (0x2, 0x4), "right": (0x8, 0x10), "middle": (0x20, 0x40)}


def click(x: float, y: float, button: str = "left", count: int = 1, stopped=lambda: False) -> None:
    if stopped():
        return
    down, up = _BUTTONS.get(button, _BUTTONS["left"])
    move(x, y)
    time.sleep(0.03)
    for _ in range(count):
        if stopped():
            return
        _send(_mouse(down), _mouse(up))
        time.sleep(0.05)


def drag(points: list[tuple[float, float]], stopped=lambda: False) -> None:
    if stopped():
        return
    move(*points[0])
    time.sleep(0.05)
    if stopped():
        return
    _send(_mouse(0x2))
    try:
        for point in points[1:]:
            time.sleep(0.05)
            if stopped():
                return
            move(*point)
        time.sleep(0.05)
    finally:
        _send(_mouse(0x4))


def scroll(x: float, y: float, dx: float, dy: float, stopped=lambda: False) -> None:
    if stopped():
        return
    move(x, y)
    if dy and not stopped():
        notches = max(1, min(25, round(abs(dy) / 100) or 1))
        _send(_mouse(0x800, -120 * notches if dy > 0 else 120 * notches))
    if dx and not stopped():
        notches = max(1, min(25, round(abs(dx) / 100) or 1))
        _send(_mouse(0x1000, 120 * notches if dx > 0 else -120 * notches))


# Apps that read key state as they handle each message (Notepad on Windows 11
# among them) lose modifiers and repeat characters when a whole chord or word
# arrives in one SendInput batch, so events go one at a time, a beat apart.
KEY_GAP_S = 0.012


def press(keys: list[str], stopped=lambda: False) -> None:
    """A chord: each key down in order, then up in reverse."""
    codes = [vk for vk, _ in (vk_for(k) for k in keys)]
    held = []
    try:
        for vk in codes:
            if stopped():
                return
            _send(_key(vk, False))
            held.append(vk)
            time.sleep(KEY_GAP_S)
    finally:
        for vk in reversed(held):
            _send(_key(vk, True))
            time.sleep(KEY_GAP_S)


def type_text(text: str, stopped=lambda: False) -> None:
    """Each character as Unicode input, so any keyboard layout types it as written. Stops between
    characters as soon as stopped() is true (a Stop from any device)."""
    for char in text.replace("\r\n", "\n"):
        if stopped():
            return
        if char in "\n\t":
            vk = VK["enter" if char == "\n" else "tab"]
            _send(_key(vk, False), _key(vk, True))
        else:
            encoded = char.encode("utf-16-le")
            units = [int.from_bytes(encoded[i:i + 2], "little") for i in range(0, len(encoded), 2)]
            _send(*[_unicode(u, False) for u in units], *[_unicode(u, True) for u in units])
        time.sleep(KEY_GAP_S)


def media(key: str) -> None:
    vk = VK["volume_" + key.split("_", 1)[1]] if key.startswith("volume_") else VK.get(
        "volume_mute" if key == "mute" else "media_" + key)
    if vk is None:
        raise ValueError(f"Unknown media key {key!r}.")
    _send(_key(vk, False), _key(vk, True))


# ---------------------------------------------------------------- apps

def start_apps() -> list[tuple[str, str]]:
    """Every Start menu entry as (name, AppUserModelID or path), desktop and Store apps alike."""
    import win32com.client

    folder = win32com.client.Dispatch("Shell.Application").NameSpace("shell:AppsFolder")
    return [(item.Name, item.Path) for item in folder.Items()]


def launch(app_path: str) -> None:
    os.startfile("shell:AppsFolder\\" + app_path)


def open_url(url: str) -> None:
    os.startfile(url)
