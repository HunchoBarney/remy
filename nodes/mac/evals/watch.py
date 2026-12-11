"""Stops the typed-path eval the moment a person touches the Mac.

A listen-only event tap sees every keyboard, mouse, trackpad and scroll event. Events a process posts (the eval's own,
or Remy's) carry that process's id; events from the hardware carry none. The first hardware event prints "human" and
the script exits. It needs the Input Monitoring access the process running the eval already holds, and never asks.
"""
import ctypes, ctypes.util, os, signal, sys, time

receipt = sys.argv[1:2] == ["--receipt"]
stopping = False

def request_stop(signum, frame):
    global stopping
    stopping = True

if receipt:
    if len(sys.argv) != 4:
        sys.exit(2)
    parent, seconds = map(int, sys.argv[2:])
    if os.getppid() != parent or not 10 <= seconds <= 185:
        sys.exit(2)
    deadline = time.monotonic() + seconds
    signal.signal(signal.SIGTERM, request_stop)

cg = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
cg.CGPreflightListenEventAccess.restype = ctypes.c_bool
if not cg.CGPreflightListenEventAccess():
    print("no-access", flush=True)
    sys.exit(2)

TAP_DISABLED = (0xFFFFFFFE, 0xFFFFFFFF)
SOURCE_PID = 41
gap = False
WATCHED = [1, 2, 3, 4, 5, 6, 7, 10, 22, 25, 26, 27, 29]  # mouse down/up/move/drag, keys, scroll, other mouse, gestures
if receipt:
    WATCHED += [11, 12]
mask = 0
for t in WATCHED:
    mask |= 1 << t
CALLBACK = ctypes.CFUNCTYPE(ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_void_p)
cg.CGEventGetIntegerValueField.restype = ctypes.c_int64
cg.CGEventGetIntegerValueField.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
cg.CGEventTapCreate.restype = ctypes.c_void_p
cg.CGEventTapCreate.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint64, CALLBACK, ctypes.c_void_p]
cg.CGEventTapEnable.argtypes = [ctypes.c_void_p, ctypes.c_bool]
tap = None

@CALLBACK
def seen(proxy, kind, event, refcon):
    global gap
    if kind in TAP_DISABLED:
        if receipt:
            gap = True
            print("gap", flush=True)
        else:
            cg.CGEventTapEnable(tap, True)
        return event
    if cg.CGEventGetIntegerValueField(event, SOURCE_PID) == 0:
        print("human " + str(kind), flush=True)
        if not receipt:
            sys.exit(0)
    return event

tap = cg.CGEventTapCreate(1, 0, 1, mask, seen, None)  # session tap, head insert, listen only
if not tap:
    print("no-tap", flush=True)
    sys.exit(2)
cf.CFMachPortCreateRunLoopSource.restype = ctypes.c_void_p
cf.CFMachPortCreateRunLoopSource.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_long]
cf.CFRunLoopGetCurrent.restype = ctypes.c_void_p
cf.CFRunLoopAddSource.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
mode = ctypes.c_void_p.in_dll(cf, "kCFRunLoopCommonModes")
cf.CFRunLoopAddSource(cf.CFRunLoopGetCurrent(), cf.CFMachPortCreateRunLoopSource(None, tap, 0), mode)
cg.CGEventTapEnable(tap, True)
print("watching", flush=True)
if receipt:
    cf.CFRunLoopRunInMode.restype = ctypes.c_int32
    cf.CFRunLoopRunInMode.argtypes = [ctypes.c_void_p, ctypes.c_double, ctypes.c_bool]
    run_mode = ctypes.c_void_p.in_dll(cf, "kCFRunLoopDefaultMode")
    while not gap and not stopping and os.getppid() == parent and time.monotonic() < deadline:
        if cf.CFRunLoopRunInMode(run_mode, 0.25, False) != 3:
            print("gap", flush=True)
            break
        if not gap and not stopping:
            print("beat", flush=True)
    cg.CGEventTapEnable(tap, False)
    if not stopping or gap:
        sys.exit(2)
    print("stopped", flush=True)
else:
    cf.CFRunLoopRun()
