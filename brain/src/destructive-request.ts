const lead = /^(?:(?:no|nope|actually|wait|sorry|oh)[,\s]+)*(?:i\s+(?:meant|said)[,\s]+)?(?:(?:hey|hi)\s+remy[,\s]+)?(?:(?:please|remy|go ahead(?:\s+and)?)[,\s]+)*(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?)?/iu;
const unnamed = /^(?:it|them|this|that|these|those|the\s+one|(?:the\s+)?(?:current|selected|highlighted|focused|previous|last|first|other|same))\b/iu;
const generic = /^(?:(?:the|my)\s+)?(?:one|item|thing|file|folder|draft|email|message|note|task|event|reminder|photo)s?(?:\s+(?:here|there|on (?:my|the) screen))?$/iu;
const named = /^(?:this|that|these|those|(?:the\s+)?(?:current|selected|highlighted|focused|previous|last|first|other|same))\s+(?:item|file|folder|draft|email|message|note|task|event|reminder|photo)\s+(?:named|called|titled)\s+\S/iu;

export function needsDeleteTarget(text: string): boolean {
  const words = text.replace(/^[\s,]+|[\s,.!?]+$/gu, "").replace(lead, "").replace(/[\s,]+(?:please|now)$/iu, "");
  const target = /^(?:permanently\s+)?(?:delete|trash|erase|remove|get rid of)(?:[\s,]+(.*))?$/iu.exec(words)
    ?? /^move\s+(.+)\s+to\s+(?:the\s+)?trash$/iu.exec(words);
  if (!target) return false;
  const choice = target[1]?.trim() ?? "";
  return !choice || (!named.test(choice) && (unnamed.test(choice) || generic.test(choice)));
}
