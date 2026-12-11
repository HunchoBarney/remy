ObjC.import('AppKit');

function run() {
  const app = $.NSApplication.sharedApplication;
  app.setActivationPolicy($.NSApplicationActivationPolicyRegular);
  const frame = $.NSMakeRect(0, 0, 440, 180);
  const style = $.NSWindowStyleMaskTitled | $.NSWindowStyleMaskClosable | $.NSWindowStyleMaskMiniaturizable;
  const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(frame, style, $.NSBackingStoreBuffered, false);
  win.title = 'Remy Scratch Notes';
  win.releasedWhenClosed = false;
  const message = $.NSTextField.labelWithString('Synthetic Notes fixture. No account, file or syncing.');
  message.frame = $.NSMakeRect(20, 100, 400, 30);
  win.contentView.addSubview(message);
  win.center;
  win.makeKeyAndOrderFront(null);
  const id = JSON.stringify({ pid: $.NSProcessInfo.processInfo.processIdentifier, window: win.windowNumber }) + '\n';
  $.NSFileHandle.fileHandleWithStandardOutput.writeData($(id).dataUsingEncoding($.NSUTF8StringEncoding));
  app.run;
}
