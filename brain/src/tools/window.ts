export function windowNote(text: string): string | undefined {
  const verb = /^\s*(minimi[sz]e|hide|close)\s+(?:the\s+)?(?!(?:it|this|that|screen|my screen)\b)\S/i.exec(text)?.[1].toLowerCase();
  if (!verb) return;
  const action = verb === "hide" ? "hide_app" : verb === "close" ? "close" : "minimize";
  return `Use window with action "${action}" and the named app. Match its name to the open apps (Cappy or Cappie is Capy). Never open, launch, or switch to the app for this request.`;
}
